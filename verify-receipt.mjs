#!/usr/bin/env node
// Offline verifier uses Node's independent Ed25519 implementation and a separately
// distributed trust anchor. No SDK, network, database or signing key is required.
import assert from 'node:assert/strict';
import {createHash,createPublicKey,verify} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';

const load=async path=>JSON.parse(await readFile(path,'utf8'));
function ordered(x) {
  if (Array.isArray(x)) return x.map(ordered);
  if (x!==null && typeof x==='object') return Object.fromEntries(Object.keys(x).sort().map(k=>[k,ordered(x[k])]));
  if (typeof x==='number') assert.ok(Number.isSafeInteger(x),'Unsafe numeric value');
  return x;
}
const encode=x=>Buffer.from(JSON.stringify(ordered(x)));
const digest=x=>'0x'+createHash('sha256').update(encode(x)).digest('hex');
async function main() {
  const {values,positionals}=parseArgs({allowPositionals:true,options:{key:{type:'string'},rpc:{type:'string'},raw:{type:'string'}}});
  assert.equal(positionals.length,1,'Usage: node verify-receipt.mjs receipt.json [--key public-key.json] [--raw rpc-transcript.json] [--rpc URL]');
  const doc=await load(positionals[0]),anchor=await load(values.key??new URL('./evidence/apex-public-key.json',import.meta.url));
  const {signature,signatureAlgorithm,publicKey,...unsigned}=doc;
  assert.equal(signatureAlgorithm,'Ed25519','Unexpected algorithm');
  assert.equal(publicKey,anchor.publicKey,'Signer does not match trusted public key');
  assert.match(publicKey,/^[A-Za-z0-9_-]{43}$/);
  assert.match(signature,/^[A-Za-z0-9_-]{86}$/);
  const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:anchor.publicKey}});
  assert.ok(verify(null,encode({...unsigned,signatureAlgorithm,publicKey}),key,Buffer.from(signature,'base64url')),'Invalid Ed25519 signature');
  assert.equal(unsigned.schema,'sidecoo.receipt.v2');
  assert.equal(unsigned.chainId,8453);
  assert.equal(unsigned.request.schema,'sidecoo.request.v2');
  assert.equal(digest(unsigned.request),unsigned.requestHash,'Canonical request hash mismatch');
  for (const field of ['mode','chainId','blockNumber','blockHash','asset','quantity','symbol','policyVersion','policy'])
    assert.deepEqual(unsigned[field],unsigned.request[field],'Request mismatch: '+field);
  for (const field of ['chainId','blockNumber','blockHash','asset','symbol','quantity'])
    assert.deepEqual(unsigned[field],unsigned.quote[field],'Quote mismatch: '+field);
  assert.equal(unsigned.verdict,unsigned.reasonCode==='PASS'?'ALLOW':'BLOCK');
  let offlineReplay=false,networkReplay=false;
  if (values.raw || values.rpc) {
    const {reproduce}=await import('./mcp-server/apex.mjs');
    if (values.raw) {
      const transcript=await load(values.raw),records=new Map();
      for (const {request,response} of transcript.rounds) for (const req of request) {
        const result=response.find(r=>r.id===req.id);
        assert.ok(result,'Missing raw RPC response');
        records.set(encode([req.method,req.params]).toString(),result);
      }
      const transport=async calls=>calls.map(c=>{
        const result=records.get(encode(c).toString());
        assert.ok(result,'Transcript missing a required RPC read');
        return result;
      });
      assert.deepEqual(await reproduce(unsigned.request,{transport}),unsigned,'Archived re-evaluation mismatch');
      offlineReplay=true;
    }
    if (values.rpc) {
      assert.deepEqual(await reproduce(unsigned.request,{rpc:values.rpc}),unsigned,'Live RPC re-evaluation mismatch');
      networkReplay=true;
    }
  }
  console.log(JSON.stringify({signatureValid:true,requestHashVerified:true,offlineReplay,networkReplay,
    receiptHash:digest(doc),requestHash:unsigned.requestHash,blockNumber:unsigned.blockNumber,verdict:unsigned.verdict,reasonCode:unsigned.reasonCode}));
}
main().catch(e=>{console.error('Verification failed. '+String(e.message).split('\n')[0]);process.exitCode=1;});
