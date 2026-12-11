import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {DIVIDEND_TX, NOTICE, historicalReceipt, makeReceipt} from '../mcp-server/apex.mjs';
import {batch,instrument} from '../mcp-server/market.mjs';
import {base64url,hashDocument,signReceipt,verifyReceipt} from '../mcp-server/receipt-format.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const {values}=parseArgs({options:{block:{type:'string',default:'68209087'},out:{type:'string',default:'.local/reproduction'}}});
const dest=resolve(root,values.out), number=Number(values.block);
const providers=[{name:'Base',url:'https://mainnet.base.org',file:'base'},{name:'dRPC',url:'https://base.drpc.org',file:'drpc'}];
for (const folder of ['rpc','receipts','sources']) await mkdir(join(dest,folder),{recursive:true});
const save=(name,v)=>writeFile(join(dest,name),JSON.stringify(v,null,2)+'\n','utf8');
const read=async path=>JSON.parse(await readFile(join(root,path),'utf8'));
const observedAt=new Date().toISOString(), signing=await crypto.subtle.generateKey('Ed25519',false,['sign','verify']);
const publicKey=base64url(await crypto.subtle.exportKey('raw',signing.publicKey));
const signed=async unsigned=>{
  const r=await signReceipt(unsigned,signing.privateKey,publicKey);
  assert.ok(await verifyReceipt(r,publicKey));
  return r;
};
// Use the immutable archived issuer response as an explicit fallback for identity lookup.
// All prices, amounts, pool discovery and multipliers below always come from live archive RPC calls.
async function issuer(url,sourceName) {
  const errors=[];
  for (const endpoint of [url,'https://r.jina.ai/'+url]) {
    try {
      const r=await fetch(endpoint,{signal:AbortSignal.timeout(14000)});
      if (!r.ok) throw Error('HTTP '+r.status);
      const raw=await r.text(), obj=JSON.parse(raw.includes('Markdown Content:')?raw.split('Markdown Content:').at(-1):raw);
      await save('sources/'+sourceName+'.json',{url,endpoint,retrievedAt:new Date().toISOString(),raw});
      return obj;
    } catch(e) {errors.push(e.message);}
  }
  const cache=await read('evidence/sources/'+sourceName+'.json');
  assert.equal(cache.url,url);
  await save('sources/'+sourceName+'.json',{...cache,refreshErrors:errors});
  return JSON.parse(cache.raw.split('Markdown Content:').at(-1));
}
const [listing,notice]=await Promise.all([
  issuer('https://api.coinbase.com/v1/tokenized-stocks?page_size=500','coinbase-list'),
  issuer(NOTICE,'coinbase-dividend')
]);
const symbols=['NVDAc','TSLAc','AMDc','ANTc'];
for (const s of symbols) {
  const token=instrument(s), matches=listing.tokens.filter(t=>t.symbol===s);
  assert.equal(matches.length,1);
  assert.equal(matches[0].contract_address.toLowerCase(),token.address.toLowerCase());
  assert.equal(Number(matches[0].decimals),token.decimals);
}
assert.equal(notice.description,'Cash Dividend');
assert.equal(notice.status,'CORPORATE_ACTION_STATUS_APPLIED');
assert.equal(notice.execution_tx_hash.toLowerCase(),DIVIDEND_TX);
assert.equal(Number(notice.execution_block_number),52041960);
function ethOutputs(rounds) {
  return rounds.flatMap(({request,response})=>request.filter(q=>q.method==='eth_call').map(q=>{
    const a=response.find(v=>v.id===q.id);
    return {params:q.params,...(a.error?{revertData:a.error.data??null}:{result:a.result})};
  }));
}
const comparisons=[];
async function twice(name,run) {
  const pair=await Promise.all(providers.map(async p=>{
    const rounds=[],opts={rpc:p.url,trace:round=>rounds.push(round)},file='rpc/'+name+'-'+p.file+'.json';
    try {
      const answer=await run(opts);
      await save(file,{provider:p.name,endpoint:p.url,retrievedAt:new Date().toISOString(),rounds});
      return {answer,outputs:ethOutputs(rounds),file};
    } catch(e) {
      await save(file,{provider:p.name,endpoint:p.url,retrievedAt:new Date().toISOString(),rounds,error:e.message});
      throw e;
    }
  }));
  assert.deepEqual(pair[1].outputs,pair[0].outputs,name+' raw eth_call outputs');
  assert.deepEqual(pair[1].answer,pair[0].answer,name+' decoded result');
  comparisons.push({case:name,rawEthCalls:pair[0].outputs.length,match:true,rawOutputHash:await hashDocument(pair[0].outputs),
    files:pair.map(x=>x.file)});
  return pair[0].answer;
}
const rows=[];
for (const symbol of symbols) for (const quantity of ['0.1','5']) {
  const name=symbol+'-'+quantity;
  const doc=await twice(name,opts=>makeReceipt({symbol,quantity,blockNumber:number},opts));
  assert.ok(doc.quote.activePools>0);
  const r=await signed(doc);
  rows.push({symbol,quantity,quote:r.quote,receipt:r});
  console.log(name+' '+r.quote.status+' '+r.quote.amountInUsdc+' USDC '+r.reasonCode+' two RPCs identical');
  // Public archive gateways meter batches over a rolling window.
  await new Promise(resolve=>setTimeout(resolve,2500));
}
const blockHash=rows[0].receipt.blockHash;
assert.ok(rows.every(row=>row.receipt.blockHash===blockHash));
const beforeWad='1000000000000000000', afterWad='1000537939576369481';
const before=await signed(await twice('dividend-before',opts=>historicalReceipt(52041959,beforeWad,opts)));
const old=await signed(await twice('dividend-after-old',opts=>historicalReceipt(52041960,beforeWad,opts)));
const acknowledged=await signed(await twice('dividend-after-acknowledged',opts=>historicalReceipt(52041960,afterWad,opts)));
assert.deepEqual([before.reasonCode,old.reasonCode,acknowledged.reasonCode],['PASS','MULTIPLIER_CHANGED','PASS']);
assert.deepEqual(old.quote,acknowledged.quote);
assert.deepEqual({...old.policy,baselineMultiplierWad:afterWad},acknowledged.policy);
assert.equal(before.quote.multiplierWad,beforeWad);
assert.equal(old.quote.multiplierWad,afterWad);
const transactions=await Promise.all(providers.map(async p=>{
  const rounds=[],opts={rpc:p.url,trace:r=>rounds.push(r)};
  const [h,tx,receipt]=await batch([['eth_getBlockByNumber',['0x31a18e8',false]],['eth_getTransactionByHash',[DIVIDEND_TX]],
    ['eth_getTransactionReceipt',[DIVIDEND_TX]]],opts);
  assert.equal(h.result.parentHash,before.blockHash);
  assert.equal(h.result.hash,old.blockHash);
  assert.equal(tx.result.hash,DIVIDEND_TX);
  assert.equal(receipt.result.status,'0x1');
  assert.equal(receipt.result.blockHash,old.blockHash);
  assert.ok(receipt.result.logs.some(l=>l.address.toLowerCase()===old.asset));
  await save('rpc/dividend-transaction-'+p.file+'.json',{provider:p.name,endpoint:p.url,rounds});
  return {blockHash:h.result.hash,parentHash:h.result.parentHash,txHash:tx.result.hash,logs:receipt.result.logs};
}));
assert.deepEqual(transactions[0],transactions[1]);
const current=await signed(await twice('dividend-current',opts=>makeReceipt({symbol:'NVDAc',quantity:'1',blockNumber:number},opts)));
assert.equal(before.quantity,current.quantity);
const replay={transactionHash:DIVIDEND_TX,eventType:notice.description,issuerStatus:notice.status,eventTime:notice.applied_at,
  issuerNotice:NOTICE,oldMultiplierWad:beforeWad,newMultiplierWad:afterWad,
  deltaBps:(BigInt(afterWad)-BigInt(beforeWad)).toString().padStart(15,'0').replace(/(\d{14})$/,'.$1').replace(/0+$/,''),
  before,afterOld:old,afterAcknowledged:acknowledged,current};
assert.equal(replay.deltaBps,'5.37939576369481');
await save('apex-benchmark.json',{schemaVersion:2,chainId:8453,blockNumber:number,blockHash,observedAt,
  blockTime:new Date(current.quote.blockTimestamp*1000).toISOString(),providers:providers.map(p=>p.url),rows});
await save('apex-replay.json',replay);
for (const row of rows) await save('receipts/'+row.symbol+'-'+row.quantity+'.json',row.receipt);
await save('apex-public-key.json',{algorithm:'Ed25519',publicKey,encoding:'base64url-raw',scope:'Stage 2 evidence edition'});
await save('receipts/dividend-before.json',before);
await save('receipts/dividend-after-old.json',old);
await save('receipts/dividend-after-acknowledged.json',acknowledged);
await save('receipts/dividend-current.json',current);
await save('apex-comparison.json',{observedAt,blockNumber:number,blockHash,identicalQuotes:8,identicalHistoricalCases:3,
  sameQuantityCurrentControl:true,matchedTransactionAndLogs:true,issuerIdentities:symbols,
  distinctReceipts:new Set([...rows.map(r=>r.receipt),before,old,acknowledged,current].map(r=>r.requestHash)).size,
  comparisons,sourceCalls:comparisons.reduce((a,c)=>a+c.rawEthCalls,0)});
console.log('Historical event: '+replay.deltaBps+' bp. '+[before,old,acknowledged].map(r=>r.verdict).join(' / ')+'.');
console.log('Eight benchmark quotes, three historical checks and one same-size current preflight independently matched. Exit 0.');
