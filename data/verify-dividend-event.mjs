import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {abiWords} from '../mcp-server/core.mjs';

const load=async file=>JSON.parse(await readFile(new URL('../evidence/'+file,import.meta.url),'utf8'));
const replay=await load('apex-replay.json');
const source=await load('sources/coinbase-dividend.json');
const notice=JSON.parse(source.raw.split('Markdown Content:').at(-1));
// Topics from the issuer interface in the Base B20 reference.
const update='0x2205df4534432b2f60654a3fdb48737ffdaf3e9edb1a498bd985bc026b15b055';
const end='0x96d64dafe2c790596430196b982ad1da3221cb3b0f4e6e2df77f2e4f71a90037';
const sources=['base','drpc'];
const outcomes=await Promise.all(sources.map(async source=>{
  const raw=await load('rpc/dividend-transaction-'+source+'.json');
  const {request,response}=raw.rounds[0];
  const get=method=>response.find(r=>r.id===request.find(q=>q.method===method).id).result;
  const tx=get('eth_getTransactionReceipt'),header=get('eth_getBlockByNumber');
  assert.equal(tx.status,'0x1');
  assert.equal(tx.transactionHash,notice.execution_tx_hash);
  assert.equal(tx.blockHash,replay.afterOld.blockHash);
  const find=topic=>{
    const hits=tx.logs.filter(l=>l.address.toLowerCase()===replay.afterOld.asset && l.topics[0]===topic);
    assert.equal(hits.length,1);
    return hits[0];
  };
  const changed=find(update),bracket=find(end);
  const [oldWad,newWad,time]=abiWords(changed.data,3);
  assert.equal(oldWad.toString(),replay.before.quote.multiplierWad);
  assert.equal(newWad.toString(),replay.afterOld.quote.multiplierWad);
  assert.equal(time,BigInt(header.timestamp));
  const payload=Buffer.from(bracket.data.slice(2),'hex');
  assert.equal(BigInt('0x'+payload.subarray(0,32).toString('hex')),32n);
  const len=Number(BigInt('0x'+payload.subarray(32,64).toString('hex')));
  assert.equal(payload.subarray(64,64+len).toString(),notice.id);
  return {asset:changed.address,transactionHash:tx.transactionHash,blockHash:tx.blockHash,
    uiMultiplierLog:changed.logIndex,topic:update,oldWad:oldWad.toString(),newWad:newWad.toString(),
    effectiveAt:new Date(Number(time)*1000).toISOString(),endAnnouncementLog:bracket.logIndex,issuerNoticeId:notice.id};
}));
assert.deepEqual(outcomes[0],outcomes[1]);
console.log(JSON.stringify({providers:sources,issuerEvent:'UIMultiplierUpdated(uint256,uint256,uint256)',
  annotation:'EndAnnouncement links the token event to the Coinbase notice UUID.',...outcomes[0],exitCode:0},null,2));
