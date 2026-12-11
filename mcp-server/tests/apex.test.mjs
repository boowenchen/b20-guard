import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {decide, makeReceipt, normalizePolicy, readQuote} from '../apex.mjs';
import {base64url, canonical, hashDocument, signReceipt, verifyReceipt} from '../receipt-format.mjs';

const read=async name=>JSON.parse(await readFile(new URL('../../evidence/'+name,import.meta.url),'utf8'));
const source=await read('rpc/NVDAc-0.1-base.json'),signed=await read('receipts/NVDAc-0.1.json'),anchor=await read('apex-public-key.json');
function sourceTransport(alter = (_q,original)=>original) {
  const calls=new Map();
  for (const {request,response} of source.rounds) for (const q of request)
    calls.set(canonical([q.method,q.params]),response.find(item=>item.id===q.id));
  return async queries=>queries.map(q=>{const value=calls.get(canonical(q));assert.ok(value,'Missing raw record');return alter(q,value);});
}
const isQuoter=q=>q[0]==='eth_call' && q[1][0].gas!==undefined;
test('raw input reproduces all selected route outputs including the amount to buy and the policy threshold',async()=>{
  const result=await makeReceipt(signed.request,{transport:sourceTransport()});
  assert.deepEqual(result.quote,signed.quote);
  assert.equal(result.requestHash,signed.requestHash);
  assert.equal(result.quote.status,'QUOTED');
  assert.equal(result.quote.amountInRaw,'13326703');
  assert.equal(decide(result.quote,normalizePolicy('NVDAc',{maxNotionalUsdc:'13.326703'})),'PASS');
  assert.equal(decide(result.quote,normalizePolicy('NVDAc',{maxNotionalUsdc:'13.326702'})),'NOTIONAL_LIMIT');
  assert.equal(decide(result.quote,normalizePolicy('NVDAc',{maxImpactBps:3})),'PRICE_IMPACT');
});
test('unavailable routes retain node revert details, and transport failures do not produce a liquidity verdict',async()=>{
  const transport=sourceTransport((q,r)=>isQuoter(q)?{error:{code:3,message:'execution reverted: test liquidity'}}:r);
  const quote=await readQuote(signed.request,{transport});
  assert.equal(quote.status,'NO_ROUTE'); assert.equal(quote.amountInUsdc,null);
  assert.ok(quote.routes.every(r=>r.revertReason==='execution reverted: test liquidity'));
  assert.equal(decide(quote,signed.policy),'NO_ROUTE');
  await assert.rejects(readQuote(signed.request,{transport:sourceTransport((q,r)=>isQuoter(q)?
    {error:{code:-32000,message:'archive state unavailable'}}:r)}),/unavailable/);
});
test('foreign chain or changed block hash stops a quote; malformed quantities and policies are rejected',async()=>{
  await assert.rejects(readQuote(signed.request,{transport:sourceTransport((q,r)=>q[0]==='eth_chainId'?{result:'0x1'}:r)}),/identity/);
  let checks=0;
  await assert.rejects(readQuote(signed.request,{transport:sourceTransport((q,r)=>{
    if(q[0]==='eth_getBlockByNumber' && ++checks===2) return {result:{...r.result,hash:'0x'+'1'.repeat(64)}};
    return r;
  })}),/hash changed/);
  await assert.rejects(readQuote({...signed.request,quantity:'0.000000001'}),/decimal/);
  assert.throws(()=>normalizePolicy('NVDAc',{unknown:'value'}));
});
test('independent trust pin, signature and request hash all bind the document',async()=>{
  assert.ok(await verifyReceipt(signed,anchor.publicKey));
  assert.equal(await verifyReceipt({...signed,verdict:'BLOCK'},anchor.publicKey),false);
  const pair=await crypto.subtle.generateKey('Ed25519',false,['sign','verify']);
  const key=base64url(await crypto.subtle.exportKey('raw',pair.publicKey));
  const {signature,publicKey,signatureAlgorithm,...unsigned}=signed;
  const other=await signReceipt(unsigned,pair.privateKey,key);
  assert.equal(await verifyReceipt(other,anchor.publicKey),false);
  const changed=await signReceipt({...unsigned,requestHash:await hashDocument({})},pair.privateKey,key);
  assert.equal(await verifyReceipt(changed,key),false);
});
