import { DurableObject } from 'cloudflare:workers';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { makeReceipt, normalizePolicy, readQuote, signReceipt } from '../mcp-server/apex.mjs';
import { units } from '../mcp-server/core.mjs';
import { base64url, canonical } from '../mcp-server/receipt-format.mjs';
import { analyticsReport, rowsToCsv } from './analytics.mjs';
import editionKey from '../evidence/apex-public-key.json' with {type:'json'};

const decimal = z.string().max(48).regex(/^\d+(?:\.\d+)?$/);
const bps = z.number().int().min(0).max(10_000);
const order = z.strictObject({
  symbol: z.enum(['NVDAc', 'TSLAc', 'AMDc', 'ANTc']),
  quantity: decimal.describe('Exact B20 output in whole token units, up to 8 decimal places'),
  blockNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().describe('Base block to replay. Omit for a current preflight.'),
  policy: z.strictObject({
    baselineMultiplierWad: z.string().max(78).regex(/^[1-9]\d*$/).optional(),
    maxImpactBps: bps.optional(), maxNavDeviationBps: bps.optional(), maxNotionalUsdc: decimal.optional(),
    maxFeedAgeSeconds: z.number().int().min(0).max(86400).optional(), requireRegularSession: z.boolean().optional()
  }).optional()
});
const iso = ms => new Date(ms).toISOString();
const now = () => iso(Date.now());
const json = (body, status = 200, headers = {}) => Response.json(body, {status, headers: {'Cache-Control': 'no-store', ...headers}});
const hashFormat = /^0x[a-f0-9]{64}$/;
const enc = new TextEncoder();
const unsignedDecimal = value => String(value).replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
const publicName = z.string().min(1).max(80).regex(/^[^\p{C}]+$/u).trim().min(1);
const registration = z.strictObject({
  integrationName:publicName, clientName:publicName, evidenceUrl:z.string().max(2048).regex(/^https:\/\/[^\s\p{C}]+$/iu)
});
const day = 86_400_000;
async function hash(value) {
  const data = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value)));
  return '0x' + Array.from(data, byte => byte.toString(16).padStart(2, '0')).join('');
}
class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function bodyJson(request, max = 16_384) {
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) throw new RequestError(415, 'Use application/json.');
  if (Number(request.headers.get('content-length')) > max) throw new RequestError(413, 'Request is too large.');
  const stream = request.body?.getReader();
  if (!stream) throw new RequestError(400, 'Missing JSON body.');
  const bytes = new Uint8Array(max);
  let size = 0;
  for (;;) {
    const chunk = await stream.read();
    if (chunk.done) break;
    if (size + chunk.value.length > max) {
      await stream.cancel();
      throw new RequestError(413, 'Request is too large.');
    }
    bytes.set(chunk.value, size);
    size += chunk.value.length;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size))); }
  catch { throw new RequestError(400, 'Invalid JSON.'); }
}
function parseOrder(data) {
  const parsed = order.safeParse(data);
  if (!parsed.success) throw new RequestError(400, 'Invalid order field: ' + (parsed.error.issues[0].path.join('.') || 'order') + '.');
  const qty = unsignedDecimal(parsed.data.quantity);
  if (qty === '0' || (qty.split('.')[1]?.length || 0) > 8) throw new RequestError(400, 'Quantity must be positive with at most eight decimals.');
  if (parsed.data.policy?.maxNotionalUsdc && (unsignedDecimal(parsed.data.policy.maxNotionalUsdc).split('.')[1]?.length || 0) > 6) {
    throw new RequestError(400, 'USDC amounts have at most six decimals.');
  }
  try {
    units(qty,8);
    return {...parsed.data, quantity:qty, policy:normalizePolicy(parsed.data.symbol, parsed.data.policy)};
  } catch { throw new RequestError(400, 'Quantity or policy amount exceeds its supported precision or range.'); }
}
function queryOrder(url) {
  const data = Object.fromEntries(url.searchParams);
  if ('blockNumber' in data) data.blockNumber = Number(data.blockNumber);
  if ('policy' in data) {
    try { data.policy = JSON.parse(data.policy); } catch { throw new RequestError(400, 'Invalid policy JSON.'); }
  }
  return data;
}
function publicClient(found) {
  if (!found || !publicName.safeParse(found.integration).success || !publicName.safeParse(found.client).success) return null;
  let proof;
  try { proof = new URL(found.evidenceUrl); } catch { return null; }
  if (proof.protocol !== 'https:' || proof.username || proof.password) return null;
  return {integration: found.integration, client: found.client, evidenceUrl: proof.href};
}
async function attribution(req, ledger, args) {
  const tag = req.headers.get('X-B20-Source') || '';
  if (['demo', 'replay', 'team', 'monitor'].includes(tag)) return {source: tag};
  if (args.blockNumber !== undefined) return {source: 'replay'};
  if (/crawler|spider|uptime|healthcheck|headlesschrome/i.test(req.headers.get('user-agent') || '')) return {source: 'monitor'};
  const bearer = /^Bearer ([\w.-]{16,256})$/.exec(req.headers.get('Authorization') || '');
  if (bearer) {
    const digest = await hash(bearer[1]);
    const saved = ledger.db.exec('SELECT integrationName AS integration,clientName AS client,evidenceUrl,status FROM integrations WHERE keyHash=?',digest).toArray()[0];
    if (saved) return {source:saved.status === 'reviewed' ? 'external' : 'pending', ...saved};
    const legacy = publicClient(ledger.legacy[digest]);
    if (legacy) return {source:'external', ...legacy};
  }
  return {source: 'unattributed'};
}
function errorResponse(err) {
  if (err instanceof RequestError) return json({error: err.message}, err.status);
  // A private RPC endpoint or access token can occur in platform error text.
  return json({error: 'The service could not complete or persist this preflight. Retry with the same inputs.'}, 503);
}
function friendlyToolError(err) {
  return {isError:true, content:[{type:'text', text:err instanceof RequestError ? err.message : 'The Base RPC or receipt ledger could not complete this request.'}]};
}
function allowedOrigin(request, env) {
  const value = request.headers.get('Origin');
  if (!value) return true;
  const origins = [new URL(request.url).origin, 'https://bankr.bot', 'https://console.bankr.bot',
    ...(env.B20_ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean)];
  return origins.includes(value);
}

export class DecisionLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = ctx.storage.sql;
    this.env = env;
    this.legacy = typeof env.B20_INTEGRATIONS === 'string' ? JSON.parse(env.B20_INTEGRATIONS) : env.B20_INTEGRATIONS || {};
    ctx.blockConcurrencyWhile(async () => {
      this.db.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, decisionKey TEXT, idem TEXT, rowJson TEXT NOT NULL)');
      this.db.exec('CREATE INDEX IF NOT EXISTS entries_at ON entries(at)');
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS entries_decision ON entries(decisionKey) WHERE decisionKey IS NOT NULL');
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS entries_idem ON entries(idem) WHERE idem IS NOT NULL');
      for (const table of ['receipts','entries']) {
        if (!this.db.exec('PRAGMA table_info(' + table + ')').toArray().some(col => col.name === 'expiresAt')) {
          this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN expiresAt INTEGER');
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS ' + table + '_expires ON ' + table + '(expiresAt) WHERE expiresAt IS NOT NULL');
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS integrations (
        id TEXT PRIMARY KEY, keyHash TEXT NOT NULL UNIQUE, integrationName TEXT NOT NULL, clientName TEXT NOT NULL,
        evidenceUrl TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','reviewed')),
        createdAt TEXT NOT NULL, approvedAt TEXT)`);
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS reviewed_client ON integrations(integrationName,clientName) WHERE status='reviewed'");
      let identity = await ctx.storage.get('signingIdentity');
      if (!identity) {
        const keys = await crypto.subtle.generateKey({name: 'Ed25519'}, true, ['sign', 'verify']);
        identity = {
          secret: await crypto.subtle.exportKey('pkcs8', keys.privateKey),
          public: await crypto.subtle.exportKey('raw', keys.publicKey),
          observedSince: now()
        };
        await ctx.storage.put('signingIdentity', identity);
      }
      this.signer = await crypto.subtle.importKey('pkcs8', identity.secret, 'Ed25519', false, ['sign']);
      this.publicKey = base64url(identity.public);
      this.observedSince = identity.observedSince;
    });
  }

  rpcOptions() {
    return {rpc:this.env.B20_BASE_RPC, fallbacks:(this.env.B20_BASE_RPC_FALLBACKS || '').split(',').map(u => u.trim()).filter(Boolean)};
  }
  async quote(args) {
    return readQuote(args, this.rpcOptions());
  }
  cleanup(ms) {
    this.db.exec('DELETE FROM entries WHERE expiresAt<=?', ms);
    this.db.exec('DELETE FROM receipts WHERE expiresAt<=?', ms);
    this.db.exec("DELETE FROM integrations WHERE status='pending' AND createdAt<=?",iso(ms-7*day));
  }
  checkAnonymousLimit() {
    const used = this.db.exec('SELECT COUNT(*) AS n FROM entries WHERE expiresAt IS NOT NULL').one().n;
    if (used >= Number(this.env.B20_ANONYMOUS_LIMIT || 250)) throw new RequestError(429,'Anonymous receipt capacity reached. Try again after older receipts expire.');
  }
  async requestIntegration(req) {
    const parsed = registration.safeParse(await bodyJson(req));
    if (!parsed.success) throw new RequestError(400,'Provide integrationName and clientName (1–80 printable characters), and a public https:// evidenceUrl.');
    const {integrationName,clientName,evidenceUrl} = parsed.data;
    const info = publicClient({integration:integrationName,client:clientName,evidenceUrl});
    if (!info) throw new RequestError(400,'Provide a public https:// evidence URL without embedded credentials.');
    const integrationId = crypto.randomUUID(), key = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await hash(key);
    this.cleanup(Date.now());
    if (this.db.exec("SELECT COUNT(*) AS n FROM integrations WHERE status='pending'").one().n >= 500) throw new RequestError(429,'Pending integration capacity reached.');
    this.db.exec("INSERT INTO integrations(id,keyHash,integrationName,clientName,evidenceUrl,status,createdAt) VALUES (?,?,?,?,?,'pending',?)",integrationId,digest,integrationName,clientName,info.evidenceUrl,now());
    return json({integrationId,key,status:'pending'},201);
  }
  async approveIntegration(req) {
    const auth = req.headers.get('Authorization') || '';
    if (!this.env.B20_OWNER_TOKEN || !auth.startsWith('Bearer ') || await hash(auth.slice(7)) !== await hash(this.env.B20_OWNER_TOKEN)) {
      throw new RequestError(403,'Owner authorization required.');
    }
    const parsed = z.strictObject({integrationId:z.uuid()}).safeParse(await bodyJson(req));
    if (!parsed.success) throw new RequestError(400,'Provide the integrationId from registration.');
    const {integrationId} = parsed.data;
    this.cleanup(Date.now());
    const row = this.db.exec('SELECT * FROM integrations WHERE id=?',integrationId).toArray()[0];
    if (!row) throw new RequestError(404,'Integration request was not found.');
    if (row.status !== 'reviewed') {
      const existing = this.db.exec("SELECT 1 FROM integrations WHERE integrationName=? AND clientName=? AND status='reviewed'",row.integrationName,row.clientName).toArray();
      if (existing.length || Object.values(this.legacy).some(c => c.integration===row.integrationName && c.client===row.clientName)) throw new RequestError(409,'This client already has a reviewed credential.');
      this.db.exec("UPDATE integrations SET status='reviewed',approvedAt=? WHERE id=?",now(),integrationId);
    }
    return json({integrationId,status:'reviewed'});
  }
  directory(cutoff) {
    const directory = {reviewed:[],pending:[]};
    for (const value of Object.values(this.legacy)) {
      const c = publicClient(value);
      if (c) directory.reviewed.push({integrationName:c.integration, clientName:c.client,evidenceUrl:c.evidenceUrl});
    }
    for (const entry of this.db.exec('SELECT id AS integrationId,integrationName,clientName,evidenceUrl,approvedAt FROM integrations WHERE createdAt<? ORDER BY integrationName,clientName,id',cutoff)) {
      const {approvedAt,...client} = entry;
      directory[approvedAt && approvedAt < cutoff ? 'reviewed' : 'pending'].push(client);
    }
    return directory;
  }
  previous(idem) {
    if (!idem) return null;
    const found = this.db.exec('SELECT rowJson FROM entries WHERE idem=?', idem).toArray()[0];
    return found ? JSON.parse(found.rowJson) : null;
  }
  loadReceipt(id) {
    return this.db.exec('SELECT body,expiresAt FROM receipts WHERE id=? AND (expiresAt IS NULL OR expiresAt>?)', id,Date.now()).toArray()[0];
  }
  append(row, decisionKey = null, idem = null, expiresAt = null) {
    this.db.exec('INSERT INTO entries(at,decisionKey,idem,rowJson,expiresAt) VALUES (?,?,?,?,?)', row.at, decisionKey, idem, JSON.stringify(row),expiresAt);
  }
  repeat(req, prior, inputHash, label) {
    if (prior.inputHash !== inputHash) throw new RequestError(409, 'This idempotency key belongs to another order.');
    const receipt = JSON.parse(this.loadReceipt(prior.receiptId).body);
    this.append({...prior, at:now(), source:'retry', originalSource:label.source, eligible:false});
    return {receipt, receiptUrl:new URL(prior.receiptPath, req.url).href, classification:'retry'};
  }
  async issue(req, args) {
    this.cleanup(Date.now());
    const label = await attribution(req, this, args);
    const temporary = label.source !== 'external';
    if (temporary) this.checkAnonymousLimit();
    const inputHash = await hash(canonical(args));
    const explicit = req.headers.get('Idempotency-Key');
    let idem = null;
    if (explicit && label.source === 'external') {
      if (!/^[\x21-\x7e]{1,128}$/.test(explicit)) throw new RequestError(400, 'Invalid idempotency key.');
      idem = await hash(canonical([label.integration, label.client, explicit]));
      const prior = this.previous(idem);
      if (prior) return this.repeat(req, prior, inputHash, label);
    }
    const receipt = await signReceipt(await makeReceipt(args, this.rpcOptions()), this.signer, this.publicKey);
    const receiptId = await hash(canonical(receipt));
    const intentHash = await hash(canonical([args.symbol, args.quantity, receipt.policyVersion, receipt.policy ?? args.policy ?? {}]));
    const at = now(), path = '/api/receipt/' + receiptId;
    const key = label.source === 'external' ? canonical([label.integration, label.client, at.slice(0, 10), intentHash]) : null;
    return this.ctx.storage.transactionSync(() => {
      const prior = this.previous(idem);
      if (prior) return this.repeat(req, prior, inputHash, label);
      const duplicate = key && this.db.exec('SELECT 1 AS hit FROM entries WHERE decisionKey=?', key).toArray().length > 0;
      const source = duplicate ? 'retry' : label.source;
      if (temporary) this.checkAnonymousLimit();
      const expires = temporary ? Date.now()+day : null;
      this.db.exec(`INSERT INTO receipts(id,body,expiresAt) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET expiresAt=
        CASE WHEN receipts.expiresAt IS NULL OR excluded.expiresAt IS NULL THEN NULL ELSE MAX(receipts.expiresAt,excluded.expiresAt) END`, receiptId,JSON.stringify(receipt),expires);
      this.append({
        at, source, originalSource:label.source, eligible:source === 'external',
        integration:label.integration ?? null, client:label.client ?? null, evidenceUrl:label.evidenceUrl ?? null,
        symbol:args.symbol, quantity:args.quantity, verdict:receipt.verdict, reasonCode:receipt.reasonCode,
        policyVersion:receipt.policyVersion, blockNumber:receipt.blockNumber, blockHash:receipt.blockHash,
        requestHash:receipt.requestHash, inputHash, intentHash, receiptId, receiptPath:path, mainnetTxHash:null, executedVolumeUsd:0
      }, duplicate ? null : key, idem, expires);
      return {receipt, receiptUrl:new URL(path, req.url).href, classification:source};
    });
  }

  report(url) {
    this.cleanup(Date.now());
    const cutoff = url.searchParams.get('asOf') ?? now();
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(cutoff) || !Number.isFinite(Date.parse(cutoff)) || Date.parse(cutoff) > Date.now()) {
      throw new RequestError(400, 'asOf must be a past UTC timestamp with milliseconds.');
    }
    const rows = Array.from(this.db.exec('SELECT seq,rowJson FROM entries WHERE at < ? ORDER BY seq', cutoff), item => {
      const {inputHash, ...row} = JSON.parse(item.rowJson);
      return {sequence:item.seq, ...row};
    });
    const report = analyticsReport(rows, cutoff, this.observedSince);
    report.integrationDirectory = this.directory(cutoff);
    const format = url.searchParams.get('format');
    if (!format) return json(report);
    if (format === 'json') return json({...report, rows}, 200, {'Content-Disposition':'attachment; filename="b20-decisions.json"'});
    if (format === 'csv') return new Response(rowsToCsv(rows), {headers:{
      'Content-Type':'text/csv; charset=utf-8', 'Content-Disposition':'attachment; filename="b20-decisions.csv"', 'Cache-Control':'no-store'
    }});
    throw new RequestError(400, 'Supported formats are json and csv.');
  }
  async mcp(req) {
    if (!allowedOrigin(req, this.env)) throw new RequestError(403, 'Unrecognized request origin.');
    if (req.method !== 'POST') return new Response(null, {status:405, headers:{Allow:'POST'}});
    const body = await bodyJson(req);
    const server = new McpServer({name:'sidecoo-b20-guard', version:'2.0.0'});
    for (const [name, description, action] of [
      ['b20_quote', 'Find a Base USDC quote for an exact quantity of a B20 stock at one block.', args => this.quote(args)],
      ['b20_preflight', 'Evaluate the order and return a signed ALLOW or BLOCK receipt and its public verification URL.', args => this.issue(req, args)]
    ]) {
      server.registerTool(name, {description, inputSchema:order,
        annotations:{readOnlyHint:name === 'b20_quote', destructiveHint:false, openWorldHint:true}},
      async args => {
        try {
          const value = await action(parseOrder(args));
          return {structuredContent:value, content:[{type:'text', text:JSON.stringify(value)}]};
        } catch (err) { return friendlyToolError(err); }
      });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined, enableJsonResponse:true});
    await server.connect(transport);
    try { return await transport.handleRequest(req, {parsedBody:body}); }
    finally { await server.close(); }
  }
  async fetch(request) {
    try {
      const url = new URL(request.url), path = url.pathname, verb = request.method;
      if (path === '/mcp') return await this.mcp(request);
      if (path === '/api/key' && verb === 'GET') return json({algorithm:'Ed25519', publicKey:this.publicKey,
        editionPublicKey:editionKey.publicKey,verifier:'verify-receipt.mjs (reference implementation)',blockhashWindowBlocks:256,
        submissionWindow:'256 blocks span about 8 minutes at 2 seconds per block, or 51 seconds at the sampled cadence. Check head height before submission. A finalized research receipt can already be expired.'});
      if (path === '/api/integrations/request' && verb === 'POST') return await this.requestIntegration(request);
      if (path === '/api/integrations/approve' && verb === 'POST') return await this.approveIntegration(request);
      if (path === '/api/analytics' && verb === 'GET') return this.report(url);
      if (path === '/api/quote' && ['POST', 'GET'].includes(verb)) {
        const args = parseOrder(verb === 'POST' ? await bodyJson(request) : queryOrder(url));
        return json(await this.quote(args));
      }
      if (path === '/api/receipt' && verb === 'POST') return json(await this.issue(request, parseOrder(await bodyJson(request))));
      if (path.startsWith('/api/receipt/') && verb === 'GET') {
        const id = path.slice('/api/receipt/'.length);
        const receipt = hashFormat.test(id) ? this.loadReceipt(id) : null;
        return receipt ? json(JSON.parse(receipt.body), 200, {'Cache-Control':receipt.expiresAt === null ? 'public, max-age=31536000, immutable' : 'no-store'}) : json({error:'Receipt was not found.'}, 404);
      }
      if (['/api/quote','/api/receipt','/api/analytics','/api/key','/api/integrations/request','/api/integrations/approve'].includes(path)) return json({error:'Unsupported HTTP method.'}, 405);
      return json({error:'Unknown route.'}, 404);
    } catch (err) { return errorResponse(err); }
  }
}

export default {
  async fetch(request, env) {
    const {pathname} = new URL(request.url);
    const mcp = pathname === '/mcp', api = pathname.startsWith('/api/');
    const origin = request.headers.get('Origin');
    let response;
    if (mcp && !allowedOrigin(request, env)) response = json({error:'Unrecognized request origin.'},403);
    else if ((api || mcp) && request.method === 'OPTIONS') response = new Response(null,{status:204});
    else if (api || mcp) {
      const {success} = await env.B20_IP_LIMIT.limit({key:request.headers.get('CF-Connecting-IP') || 'local'});
      response = success ? await env.LEDGER.getByName('stock-maxxing-2026').fetch(request) :
        json({error:'Rate limit reached. Retry in one minute.'},429,{'Retry-After':'60'});
    }
    else response = await env.ASSETS.fetch(request);
    const reply = new Response(response.body, response);
    reply.headers.set('X-B20-Runtime', 'worker');
    reply.headers.set('X-Content-Type-Options', 'nosniff');
    if (api || (mcp && origin && allowedOrigin(request, env))) {
      reply.headers.set('Access-Control-Allow-Origin', mcp ? origin : '*');
      if (mcp) reply.headers.append('Vary','Origin');
      reply.headers.set('Access-Control-Expose-Headers','X-B20-Runtime, MCP-Protocol-Version');
      if (request.method === 'OPTIONS') {
        reply.headers.set('Access-Control-Allow-Methods',mcp ? 'POST, OPTIONS' : 'GET, POST, OPTIONS');
        reply.headers.set('Access-Control-Allow-Headers','Accept, Content-Type, Authorization, Idempotency-Key, X-B20-Source, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID');
        reply.headers.set('Access-Control-Max-Age','600');
      }
    }
    return reply;
  }
};
