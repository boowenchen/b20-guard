import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {copyFile, cp, mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:net';
import path from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {stripVTControlCharacters as plain} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {verifyReceipt} from '../../mcp-server/receipt-format.mjs';
import {directory, localEnvironment, wrangler} from '../local-tools.mjs';

const root = path.resolve(directory, '..'), evidence = path.join(root,'evidence','worker');
await mkdir(evidence,{recursive:true});
const run = path.join(directory,'.local','qa-' + randomUUID().slice(0,12));
const sealed = path.join(run,'package');
await mkdir(sealed,{recursive:true});
// Exercise the exact deployment bundle. A rebuild in another workspace task
// must not hot-reload a service halfway through a receipt or signer restart test.
const runtimeConfig = JSON.parse(await readFile(path.join(directory,'wrangler.jsonc'),'utf8'));
runtimeConfig.main = './index.mjs';
runtimeConfig.assets.directory = './assets';
runtimeConfig.find_additional_modules = false;
runtimeConfig.no_bundle = true;
delete runtimeConfig.build;
delete runtimeConfig.$schema;
await copyFile(path.join(directory,'.wrangler','bundle','index.js'),path.join(sealed,'index.mjs'));
await cp(path.join(root,'web','dist'),path.join(sealed,'assets'),{recursive:true});
const publicConfig = path.join(sealed,'public-config.json');
const rateConfig = path.join(sealed,'rate-config.json');
await writeFile(rateConfig,JSON.stringify(runtimeConfig),'utf8');
// The suite represents several independent clients behind one loopback IP.
// Exercise the unmodified public limit separately against the same bundle.
runtimeConfig.ratelimits[0].simple.limit = 500;
await writeFile(publicConfig,JSON.stringify(runtimeConfig),'utf8');
const save = (name, obj) => writeFile(path.join(evidence,name), typeof obj === 'string' ? obj : JSON.stringify(obj,null,2) + '\n','utf8');
const tests = [], runtimeLogs = [];
let worker;
const benchmark = JSON.parse(await readFile(path.join(root,'evidence','apex-benchmark.json'),'utf8'));
const pinned = {symbol:'NVDAc', quantity:'0.1', blockNumber:benchmark.blockNumber};
const packaged = benchmark.rows.find(row => row.symbol === pinned.symbol && row.quantity === pinned.quantity);
assert.ok(packaged);
const verify = (name, condition) => { assert.ok(condition,name); tests.push(name); };
const post = (payload, extra = {}) => ({method:'POST',headers:{'Content-Type':'application/json', ...extra},body:JSON.stringify(payload)});
async function freePort() {
  const server = createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port = server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}
async function start(port, state, config) {
  const args = [wrangler,'dev','--local','--ip','127.0.0.1','--port',String(port),'--persist-to',state,'--config',config || publicConfig];
  worker = spawn(process.execPath,args,{cwd:directory,env:localEnvironment(),windowsHide:true,stdio:['ignore','pipe','pipe']});
  const messages = [];
  for (const pipe of [worker.stdout,worker.stderr]) pipe.on('data',chunk=>messages.push(plain(chunk.toString())));
  runtimeLogs.push(messages);
  const base = 'http://127.0.0.1:' + port;
  const deadline = Date.now()+60_000;
  while (Date.now()<deadline) {
    if (worker.exitCode!==null) throw Error('Wrangler exited on startup. ' + messages.join('').slice(-1400));
    try { if ((await fetch(base + '/api/key',{signal:AbortSignal.timeout(1500)})).ok) return base; } catch {}
    await pause(250);
  }
  throw Error('Worker startup timed out. ' + messages.join('').slice(-1400));
}
async function stop() {
  if (!worker || worker.exitCode!==null) return;
  const child = worker;
  const exited = new Promise(resolve=>child.once('exit',resolve));
  if (process.platform==='win32') {
    // Wrangler owns the workerd subprocess and on Windows both need to exit.
    spawnSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});
  } else { child.kill('SIGTERM'); }
  await exited;
  worker = null;
}
async function responseJson(url, init) {
  const response = await fetch(url,init);
  if (!response.ok) throw Error('HTTP ' + response.status + ' at ' + new URL(url).pathname + ': ' + (await response.text()).slice(0,200));
  return response.json();
}
async function checkExternalAttribution() {
  const credential = randomBytes(32).toString('base64url');
  const credentialId = '0x' + createHash('sha256').update(credential).digest('hex');
  const config = structuredClone(runtimeConfig);
  const owner = randomBytes(32).toString('base64url');
  config.vars = {...config.vars,B20_OWNER_TOKEN:owner,B20_ANONYMOUS_LIMIT:'3',B20_INTEGRATIONS:JSON.stringify({[credentialId]:{
    integration:'fixture-team',client:'fixture-client',evidenceUrl:'https://example.org/synthetic-test-only'
  }})};
  const fixtureConfig = path.join(sealed,'fixture-config.json');
  await writeFile(fixtureConfig,JSON.stringify(config),'utf8');
  const port = await freePort(), state = path.join(run,'attribution-runtime');
  const base = await start(port,state,fixtureConfig);
  const headers = {Authorization:'Bearer ' + credential,'Idempotency-Key':randomUUID()};
  const current = {symbol:'NVDAc',quantity:'0.1'};
  const issue = (args,heads) => responseJson(base + '/api/receipt',post(args,heads));
  const [first, duplicate] = await Promise.all([issue(current,headers),issue(current,headers)]);
  const classes = [first.classification,duplicate.classification].sort();
  assert.deepEqual(classes,['external','retry']);
  verify('Concurrent retries produce one eligible decision and the original signed receipt',first.receiptUrl===duplicate.receiptUrl);
  const conflict = await fetch(base + '/api/receipt', post({...current,quantity:'0.2'},headers));
  verify('Reusing a client idempotency key with a different order returns 409',conflict.status===409);
  const third = await issue({...current,quantity:'0.1000'},{Authorization:headers.Authorization});
  verify('Repeated normalized intent on one UTC date is excluded',third.classification==='retry');
  const alternative = await issue({...current,quantity:'0.2'},{Authorization:headers.Authorization});
  verify('Different quantity yields a second eligible decision',alternative.classification==='external');
  const replay = await issue(pinned,{Authorization:headers.Authorization});
  verify('Pinned replay by a reviewed integration is excluded',replay.classification==='replay');
  const demo = await issue(current,{Authorization:headers.Authorization,'X-B20-Source':'demo'});
  verify('Explicit demo by a reviewed integration is excluded',demo.classification==='demo');
  const application = {integrationName:'Example Research',clientName:'研究團隊',evidenceUrl:'https://example.org/watch?v=proof'};
  verify('Registration rejects non-HTTPS evidence',(await fetch(base+'/api/integrations/request',post({...application,evidenceUrl:'http://example.org'}))).status===400);
  const registered = await responseJson(base+'/api/integrations/request',post(application));
  assert.match(registered.key,/^[A-Za-z0-9_-]{43}$/);
  const apiAuth = {Authorization:'Bearer '+registered.key};
  const approve = auth => fetch(base+'/api/integrations/approve',post({integrationId:registered.integrationId},auth));
  verify('Fresh integration key works immediately as pending',(await issue(current,apiAuth)).classification==='pending');
  const pending = await responseJson(base+'/api/analytics');
  assert.deepEqual(pending.integrationDirectory.pending[0],{integrationId:registered.integrationId,...application});
  assert.equal(pending.windows.last72h.excluded.pending,1);
  verify('Pending calls cannot increase external KPIs',pending.windows.last72h.decisions===2);
  verify('Owner token is required for approval',(await approve(apiAuth)).status===403);
  verify('Anonymous write cap returns HTTP 429 before another RPC read',(await fetch(base+'/api/receipt',post(current))).status===429);
  verify('Owner approval marks the requested integration reviewed',(await (await approve({Authorization:'Bearer '+owner})).json()).status==='reviewed');
  verify('Same key qualifies after approval',(await issue(current,apiAuth)).classification==='external');
  const usage = await responseJson(base + '/api/analytics?format=json');
  assert.deepEqual([usage.windows.last72h.integrations,usage.windows.last72h.clients,usage.windows.last72h.decisions,usage.windows.last72h.distinctDecisions],[2,2,3,3]);
  assert.deepEqual(usage.integrationDirectory.pending,[]);
  verify('Both reviewed and legacy integrations appear without credentials',usage.integrationDirectory.reviewed.length===2 &&
    ![registered.key,credential,owner,credentialId].some(secret=>JSON.stringify(usage).includes(secret)));
  await save('attribution-fixture.json',{provenance:'Isolated local QA tenant. Excluded from the product ledger and all adoption claims.',data:usage});
  await stop();
  // Advance only the expiry timestamp in the stopped, disposable local ledger.
  const dbFile = (await readdir(state,{recursive:true})).find(name=>name.includes('DecisionLedger') && /[a-f0-9]{64}\.sqlite$/.test(name));
  const db = new DatabaseSync(path.join(state,dbFile));
  const expired = db.prepare('SELECT id FROM receipts WHERE expiresAt IS NOT NULL LIMIT 1').get().id;
  try {
    db.exec('UPDATE entries SET expiresAt=1 WHERE expiresAt IS NOT NULL; UPDATE receipts SET expiresAt=1 WHERE expiresAt IS NOT NULL');
  } finally { db.close(); }
  await start(port,state,fixtureConfig);
  verify('Expired anonymous receipts are inaccessible',(await fetch(base+'/api/receipt/'+expired)).status===404);
  const afterExpiry = await responseJson(base+'/api/analytics');
  verify('Expiry prunes temporary rows and preserves reviewed activity',afterExpiry.windows.last72h.excluded.pending===0 && afterExpiry.windows.last72h.decisions===3);
  verify('Capacity is available after expiry',(await issue(current,{})).classification==='unattributed');
  await stop();
}

try {
  const port = await freePort(), state = path.join(run,'public-runtime');
  const base = await start(port,state);
  const head = await fetch(base+'/',{method:'HEAD'});
  verify('Homepage identifies the Worker runtime',head.status===200 && head.headers.get('X-B20-Runtime')==='worker');
  verify('Analytics page is served by Workers Static Assets',(await fetch(base+'/analytics')).ok);
  const identity = await responseJson(base+'/api/key');
  verify('Durable signing identity exposes a raw Ed25519 public key',identity.algorithm==='Ed25519' && identity.publicKey.length===43);
  verify('Public key documents edition signer, verifier and blockhash window',identity.editionPublicKey===packaged.receipt.publicKey && identity.blockhashWindowBlocks===256 && identity.verifier.includes('reference implementation'));
  verify('Submission window records measured cadence and warns about finalized research blocks',
    identity.submissionWindow.includes('51 seconds') && identity.submissionWindow.includes('can already be expired'));
  const query = new URLSearchParams(pinned);
  const q1 = await responseJson(base+'/api/quote?'+query), q2 = await responseJson(base+'/api/quote',post(pinned));
  assert.deepEqual(q1,q2);
  assert.deepEqual(q1,packaged.quote);
  verify('GET and POST compute the same real USDC exact-output quote',q1.chainId===8453 && q1.blockNumber===pinned.blockNumber && BigInt(q1.amountInRaw)>0n);
  await save('quote.json', {input:pinned,get:q1,post:q2});
  const client = new Client({name:'fresh-worker-acceptance',version:'2.0'});
  let list, allow, block;
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp')));
    list = await client.listTools();
    assert.deepEqual(list.tools.map(tool=>tool.name).sort(),['b20_preflight','b20_quote']);
    const receipt = async args => {
      const response = await client.callTool({name:'b20_preflight',arguments:args});
      assert.ok(!response.isError,response.content?.[0]?.text);
      return response;
    };
    allow = await receipt(pinned);
    block = await receipt({...pinned,policy:{baselineMultiplierWad:'1000000000000000000'}});
    for (const [call,verdict] of [[allow,'ALLOW'],[block,'BLOCK']]) {
      const envelope = call.structuredContent;
      assert.equal(envelope.receipt.verdict,verdict);
      assert.equal(envelope.classification,'replay');
      assert.equal(new URL(envelope.receiptUrl).origin,base);
      assert.deepEqual(envelope.receipt,await responseJson(envelope.receiptUrl));
      assert.equal(await verifyReceipt(envelope.receipt,identity.publicKey),true);
    }
  } finally { await client.close(); }
  verify('Fresh MCP client lists tools and verifies pinned ALLOW and BLOCK receipts',true);
  const payload = ({signature,publicKey,...data}) => data;
  assert.deepEqual(payload(allow.structuredContent.receipt), payload(packaged.receipt));
  verify('Worker and offline benchmark issuers sign the same decision payload',true);
  verify('Old multiplier is the specific rejection reason',block.structuredContent.receipt.reasonCode==='MULTIPLIER_CHANGED');
  verify('Changing a signed quantity breaks verification',!await verifyReceipt({...allow.structuredContent.receipt,quantity:'99'},identity.publicKey));
  await save('mcp.json',{transport:'SDK StreamableHTTPClientTransport → local Wrangler workerd',server:base+'/mcp',
    signatureAuthority:identity,toolsList:list,allow,block});
  const current = {symbol:'TSLAc',quantity:'0.1'};
  const demo = await responseJson(base+'/api/receipt',post(current,{'X-B20-Source':'demo'}));
  verify('Current Base read issues a signed demo receipt',demo.classification==='demo' && await verifyReceipt(demo.receipt,identity.publicKey));
  const anonymous = await responseJson(base+'/api/receipt',post(current,{'X-B20-Source':'external','X-B20-Integration':'self-declared'}));
  verify('An anonymous caller cannot self-declare a credited integration',anonymous.classification==='unattributed');
  await save('current-mainnet.json',{provenance:'Local acceptance calls using current mainnet reads',input:current,demo,anonymous});
  const s = await responseJson(base+'/api/analytics');
  const download = await responseJson(base+s.exports.json);
  const csv = await (await fetch(base+s.exports.csv)).text();
  const w = s.windows.last72h;
  assert.equal(w.decisions,0);
  for (const [code,count] of Object.entries(w.excluded)) {
    assert.equal(count,download.rows.filter(row=>row.source===code && row.at>=w.start && row.at<w.end).length);
  }
  assert.deepEqual([w.excluded.replay,w.excluded.demo,w.excluded.unattributed],[2,1,1]);
  assert.deepEqual(s.windows,download.windows);
  assert.equal(csv.trimEnd().split('\r\n').length,download.rows.length+1);
  verify('Downloadable ledger accounts for each local call and zero verified external clients',w.clients===0 && w.integrations===0);
  await save('analytics.json',download);
  await save('analytics.csv',csv);
  const unauthorizedOrigin = await fetch(base+'/mcp', {method:'GET',headers:{Origin:'https://unknown.invalid'}});
  verify('Foreign browser origins receive HTTP 403',unauthorizedOrigin.status===403);
  const bankr = await fetch(base+'/mcp',{method:'OPTIONS',headers:{Origin:'https://bankr.bot','Access-Control-Request-Method':'POST',
    'Access-Control-Request-Headers':'Content-Type, MCP-Protocol-Version'}});
  verify('Bankr browser-origin preflight succeeds with protocol headers',bankr.status===204 &&
    bankr.headers.get('Access-Control-Allow-Origin')==='https://bankr.bot' && /mcp-protocol-version/i.test(bankr.headers.get('Access-Control-Allow-Headers')));
  const externalWeb = await fetch(base+'/api/receipt',{method:'OPTIONS',headers:{Origin:'https://integration.example','Access-Control-Request-Method':'POST'}});
  verify('Third-party browser clients can read the public API',externalWeb.status===204 && externalWeb.headers.get('Access-Control-Allow-Origin')==='*');
  const invalid = await fetch(base+'/api/receipt',post({...pinned,symbol:'FAKE'}));
  verify('Invalid asset returns HTTP 400',invalid.status===400);
  const oversized = await fetch(base+'/api/receipt',post({...pinned,policy:{baselineMultiplierWad:'9'.repeat(78)}}));
  verify('Out-of-range numeric input receives HTTP 400',oversized.status===400);
  await stop();
  await start(port,state);
  assert.deepEqual(await responseJson(base+'/api/key'),identity);
  assert.deepEqual(await responseJson(allow.structuredContent.receiptUrl),allow.structuredContent.receipt);
  verify('Restart retains issuer key, receipt URL, signature and the ledger',
    (await responseJson(base+s.exports.json)).rows.length===download.rows.length);
  await stop();
  await checkExternalAttribution();
  const rateBase = await start(await freePort(),path.join(run,'ip-rate'),rateConfig);
  let rateStatus = 0;
  for (let i=0; i<41 && rateStatus!==429; i++) rateStatus=(await fetch(rateBase+'/api/key')).status;
  verify('One IP reaches HTTP 429 at the configured rate',rateStatus===429);
  await stop();
  await save('acceptance.json',{status:'passed',exitCode:0,observedAt:new Date().toISOString(),tests,
    compiledEntrySha256:createHash('sha256').update(await readFile(path.join(sealed,'index.mjs'))).digest('hex'),
    invocation:'node worker/tests/accept.mjs',publicDeployment:false,bankrConsoleSession:false,
    externalTeamsObservedInProductLedger:0,workerSource:'worker/index.mjs',publishableLedger:'analytics.json',
    isolatedAttributionFixture:'attribution-fixture.json',receiptEvidence:'mcp.json',currentMainnetReads:'current-mainnet.json'});
  console.log(tests.length+' Worker checks passed.');
} finally {
  await stop();
  await save('wrangler-runtime.log',runtimeLogs.map((lines,i)=>'Local runtime '+(i+1)+'\n'+lines.join('')).join('\n'));
}
