import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

// Re-run the public CLI exactly as a reviewer would, once against each provider's original bytes.
const run=promisify(execFile),root=fileURLToPath(new URL('../',import.meta.url));
const io=async name=>JSON.parse(await readFile(new URL('../evidence/'+name,import.meta.url),'utf8'));
const [summary,benchmark,replay]=await Promise.all(['apex-comparison.json','apex-benchmark.json','apex-replay.json'].map(io));
assert.equal(benchmark.rows.length,8);
assert.equal(new Set(benchmark.rows.map(row=>row.symbol+':'+row.quantity)).size,8);
assert.equal(new Set(benchmark.rows.map(row=>row.receipt.blockHash)).size,1);
assert.deepEqual(benchmark.providers,['https://mainnet.base.org','https://base.drpc.org']);
assert.equal(summary.distinctReceipts,12);
assert.equal(replay.current.quantity,replay.before.quantity);
assert.deepEqual(replay.afterOld.quote,replay.afterAcknowledged.quote);
assert.deepEqual([replay.before.verdict,replay.afterOld.verdict,replay.afterAcknowledged.verdict],['ALLOW','BLOCK','ALLOW']);
const cases=[];
for (const record of summary.comparisons) {
  assert.ok(record.match);
  const receipts=await Promise.all(record.files.map(async file=>{
    const args=['verify-receipt.mjs','evidence/receipts/'+record.case+'.json','--raw','evidence/'+file];
    const {stdout}=await run(process.execPath,args,{cwd:root,windowsHide:true});
    const result=JSON.parse(stdout);
    assert.ok(result.signatureValid && result.requestHashVerified && result.offlineReplay);
    return result;
  }));
  assert.deepEqual(receipts[0],receipts[1]);
  cases.push({name:record.case,transcripts:record.files,...receipts[0]});
}
assert.equal(new Set(cases.map(c=>c.receiptHash)).size,12);
const txA=await io('rpc/dividend-transaction-base.json'),txB=await io('rpc/dividend-transaction-drpc.json');
function eventProof(doc) {
  const {request,response}=doc.rounds[0];
  const get=m=>response.find(v=>v.id===request.find(x=>x.method===m).id).result;
  const event=get('eth_getTransactionReceipt'),h=get('eth_getBlockByNumber');
  assert.equal(h.parentHash,replay.before.blockHash);
  assert.equal(h.hash,replay.afterOld.blockHash);
  assert.equal(event.transactionHash,replay.transactionHash);
  assert.equal(event.blockHash,h.hash);
  assert.equal(event.status,'0x1');
  return {transactionHash:event.transactionHash,blockHash:h.hash,parentHash:h.parentHash,
    tokenLogs:event.logs.filter(l=>l.address.toLowerCase()===replay.before.asset)};
}
const event=eventProof(txA);
assert.ok(event.tokenLogs.length);
assert.deepEqual(event,eventProof(txB));
console.log(JSON.stringify({result:'PASS',trustedSigner:'evidence/apex-public-key.json',offline:true,
  signaturesAndRequestHashes:cases.length,completeProviderReplays:cases.length*2,matchedEvent:true,
  eventTransaction:event.transactionHash,tokenLogCount:event.tokenLogs.length,cases},null,2));
