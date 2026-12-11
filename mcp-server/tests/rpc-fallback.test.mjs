import assert from 'node:assert/strict';
import test from 'node:test';
import {batch} from '../market.mjs';

test('HTTP and JSON-RPC limits switch providers immediately and keep the working provider for subsequent pinned reads', async t => {
  const endpoints = ['https://primary.example','https://backup-one.example','https://backup-two.example'];
  const visited = [];
  const block = '0x410cebf';
  t.mock.method(globalThis,'fetch',async (url, options) => {
    visited.push(url);
    const [call] = JSON.parse(options.body);
    assert.deepEqual(call.params,[block,false]);
    if (url === endpoints[0]) return new Response(null,{status:429});
    const result = url === endpoints[1] ? {error:{code:-32005,message:'Request limit exceeded'}} : {result:{number:block}};
    return Response.json([{id:call.id,jsonrpc:'2.0',...result}]);
  });
  const options = {rpc:endpoints[0],fallbacks:endpoints.slice(1)};
  const calls = [['eth_getBlockByNumber',[block,false]]];
  assert.equal((await batch(calls,options))[0].result.number,block);
  assert.equal((await batch(calls,options))[0].result.number,block);
  assert.deepEqual(visited,[...endpoints,endpoints[2]]);
});
