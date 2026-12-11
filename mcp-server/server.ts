import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { z } from 'zod';
import { BASE_RPC, checkOnchain, evaluateScenario, inspectToken, marketHours } from './core.mjs';
import { makeReceipt, readQuote, signReceipt } from './apex.mjs';
import { registry } from './market.mjs';
import { base64url } from './receipt-format.mjs';

const decimal = z.string().max(80).regex(/^\d+(\.\d+)?$/);
const address = z.string().regex(/^0x[\da-fA-F]{40}$/);
const seconds = z.number().int().nonnegative().max(2147483647);
const scenario = z.strictObject({
  quantity:decimal.describe('Raw B20 tokens, up to 18 decimal places'), quote:decimal.describe('Quoted USD per raw token'),
  reference:decimal.describe('Reference USD per raw token, already multiplier adjusted'), cap:decimal, spent:decimal,
  multiplier:decimal.describe('Current decimal multiplier, e.g. 1.015'), snapshot:decimal,
  oracleMultiplier:decimal.optional().describe('Decimal registry multiplier. Defaults to the token value in scenario mode.'),
  feedAgeSeconds:z.number().int().min(-2147483647).max(2147483647), maxAgeSeconds:seconds,
  maxSpreadBps:z.number().int().min(0).max(10000), marketOpen:z.boolean(), attested:z.boolean(),
  allowed:z.boolean().default(true), breaker:z.boolean().default(false), hasPolicy:z.boolean().default(true),
  sourceAvailable:z.boolean().default(true), feedInSession:z.boolean().default(true)
});
const readOnly = {readOnlyHint:true,destructiveHint:false,idempotentHint:true};
const order = z.strictObject({
  symbol:z.enum(['NVDAc','TSLAc','AMDc','ANTc']),quantity:z.string().regex(/^\d{1,24}(\.\d{1,8})?$/)
    .describe('Exact B20 token output. The quote is total USDC required.'),
  blockNumber:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().describe('Defaults to the finalized Base block.')
});
const policy = z.strictObject({
  baselineMultiplierWad:z.string().regex(/^[1-9]\d{0,77}$/).optional(),
  maxImpactBps:z.number().int().min(0).max(10000).optional(),maxNavDeviationBps:z.number().int().min(0).max(10000).optional(),
  maxNotionalUsdc:decimal.optional(),maxFeedAgeSeconds:z.number().int().min(0).max(86400).optional(),requireRegularSession:z.boolean().optional()
});
const signingKey=crypto.subtle.generateKey('Ed25519',false,['sign','verify']) as Promise<CryptoKeyPair>;
const keyInfo=async()=>({
  algorithm:'Ed25519', encoding:'base64url-raw', scope:'MCP server process',
  publicKey:base64url(await crypto.subtle.exportKey('raw',(await signingKey).publicKey)),
  verifier:'verify-receipt.mjs (reference implementation)', blockhashWindowBlocks:256,
  submissionWindow:'Use a source within the previous 256 Base blocks at inclusion. That is about 8 minutes at 2 seconds per block. A measured 256-block interval was 51 seconds. Check head height before submitting. A finalized research receipt may already be outside the window.'
});
const localReceipts=new Map<string,Record<string,unknown>>();
function output(value:Record<string,unknown>) {
  return {structuredContent:value,content:[{type:'text' as const,text:JSON.stringify(value)}]};
}
function server(origin?:string) {
  const mcp = new McpServer({name:'sidecoo-b20-guard',version:'2.0.0'});
  mcp.registerTool('b20_quote',{
    description:'Find the least USDC required to receive the exact B20 quantity across two Slipstream factories at one Base block.',
    inputSchema:order,annotations:{...readOnly,openWorldHint:true}
  },async args=>output(await readQuote(args,{rpc:process.env.B20_BASE_RPC || BASE_RPC})));
  mcp.registerTool('b20_preflight',{
    description:'Evaluate the exact quote under a stated policy. Return a signed, block-pinned ALLOW or BLOCK receipt.',
    inputSchema:order.extend({policy:policy.optional()}),annotations:{...readOnly,openWorldHint:true}
  },async args=>{
    const keys=await signingKey;
    const receipt=await signReceipt(await makeReceipt(args,{rpc:process.env.B20_BASE_RPC || BASE_RPC}),keys.privateKey,keys.publicKey);
    if (origin) {
      localReceipts.set(receipt.requestHash,receipt);
      if (localReceipts.size>256) localReceipts.delete(localReceipts.keys().next().value!);
    }
    return output({receipt,receiptUrl:origin ? origin+'/api/receipt/'+receipt.requestHash : null,classification:'local'});
  });
  mcp.registerTool('b20_signing_key',{
    description:'Public Ed25519 verification key for this server process. Save it separately from the receipt.',
    inputSchema:z.strictObject({}),annotations:{...readOnly,openWorldHint:false}
  },async ()=>output(await keyInfo()));
  mcp.registerTool('b20_inspect_token',{
    description:'Inspect a registry symbol on Base at one RPC block. Snapshot mode returns the dated evidence and pool provenance offline.',
    inputSchema:z.strictObject({symbol:z.string().max(16),mode:z.enum(['live','snapshot']).default('live')}),
    annotations:{...readOnly,openWorldHint:true}
  },async ({symbol,mode})=>{
    const entry = registry.tokens.find((t:{symbol:string})=>t.symbol===symbol);
    if (!entry) throw Error('Unknown symbol. Available: '+registry.tokens.map((x:{symbol:string})=>x.symbol).join(', '));
    if (mode === 'snapshot') return output({mode:'registry_snapshot',chainId:registry.chainId,block:registry.block,token:entry});
    return output(await inspectToken(registry,symbol,process.env.B20_BASE_RPC || BASE_RPC));
  });
  mcp.registerTool('b20_market_hours_status',{
    description:'Report the scheduled New York core equity session. Accounts for DST, holidays and early closes. Live venue halts are outside this calendar.',
    inputSchema:z.strictObject({at:z.iso.datetime({offset:true}).optional().describe('ISO 8601 instant. Defaults to now.')}),
    annotations:{...readOnly,openWorldHint:false}
  },async ({at})=>output(marketHours(at ? new Date(at) : new Date())));
  mcp.registerTool('b20_simulate_agent_order',{
    description:'Run an explicitly hypothetical unsigned order with supplied policy, NAV and session assumptions. A pass is a scenario result only.',
    inputSchema:scenario,annotations:{...readOnly,openWorldHint:false}
  },async args=>output({mode:'hypothetical',...evaluateScenario(args)}));
  mcp.registerTool('b20_check_guardrail',{
    description:'Read simulateCheck on the operator-configured deployed guard. Returns the effective onchain preflight, block and remaining USD before the order.',
    inputSchema:z.strictObject({agent:address,token:address,quantity:decimal.describe('Raw token quantity, normalized to 18 decimals'),quote:decimal.describe('Quoted USD per raw token, up to 8 decimals'),
      quotedCostUsd:decimal.optional().describe('Exact total USDC cost for a quote policy'),
      impactBpsCeil:z.number().int().min(0).max(65535).optional().describe('Adverse price impact rounded up to a whole basis point')}),
    annotations:{...readOnly,openWorldHint:true}
  },async args=>{
    if (!process.env.B20_GUARD || !process.env.B20_GUARD_CHAIN_ID) throw Error('Configure B20_GUARD and B20_GUARD_CHAIN_ID. See the local demo in README.');
    const chainId = Number(process.env.B20_GUARD_CHAIN_ID);
    if (![31337,84532,8453].includes(chainId)) throw Error('Unsupported guard chain.');
    const url = process.env.B20_GUARD_RPC || (chainId===8453 ? BASE_RPC : '');
    if (!url) throw Error('Set B20_GUARD_RPC to the matching local or Base Sepolia node.');
    return output(await checkOnchain({...args,quotedCostUsd:args.quotedCostUsd,impactBpsCeil:args.impactBpsCeil,url,chainId,guard:process.env.B20_GUARD}));
  });
  return mcp;
}
const {values} = parseArgs({options:{http:{type:'boolean'},port:{type:'string',default:'3847'}}});
if (values.http) {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port<1 || port>65535) throw Error('Invalid port');
  const app = createMcpExpressApp({host:'127.0.0.1'});
  app.get('/api/key',async (_req,res)=>{res.json(await keyInfo());});
  app.get('/api/receipt/:hash',(req,res)=>{
    const receipt=localReceipts.get(req.params.hash);
    if (!receipt) {res.status(404).json({error:'Receipt unavailable in this process'});return;}
    res.json(receipt);
  });
  app.post('/mcp',async (req,res)=>{
    const mcp = server('http://127.0.0.1:'+port);
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.on('close',()=>{void transport.close(); void mcp.close();});
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req,res,req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({jsonrpc:'2.0',error:{code:-32603,message:'MCP transport failed'},id:null});
    }
  });
  app.all('/mcp',(_req,res)=>res.set('Allow','POST').status(405).end());
  app.listen(port,'127.0.0.1',()=>console.error('B20 Guard MCP listening at http://127.0.0.1:'+port+'/mcp'));
} else {
  await server().connect(new StdioServerTransport());
}

