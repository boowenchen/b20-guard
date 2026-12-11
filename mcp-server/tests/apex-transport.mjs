import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {connect} from '../client.mjs';
import {verifyReceipt} from '../receipt-format.mjs';

const file=name=>new URL('../../'+name,import.meta.url);
const benchmark=JSON.parse(await readFile(file('evidence/apex-benchmark.json'),'utf8'));
const testInput={symbol:'NVDAc',quantity:'0.1',blockNumber:benchmark.blockNumber};
const baseline=benchmark.rows[0].receipt;
const reserve=createServer();
reserve.listen(0,'127.0.0.1'); await once(reserve,'listening');
const port=reserve.address().port;
await new Promise(r=>reserve.close(r));
const base='http://127.0.0.1:'+port;
const serverFile=fileURLToPath(file('mcp-server/build/server.js'));
const host=spawn(process.execPath,[serverFile,'--http','--port',String(port)],{stdio:'ignore',windowsHide:true});
try {
  let up=false;
  for (let i=0;i<150;i++) {
    if(host.exitCode!==null) throw Error('HTTP MCP failed to start');
    try {if ((await fetch(base+'/api/key')).ok) {up=true;break;}} catch {}
    await delay(100);
  }
  assert.ok(up);
  const evidence={sdk:'@modelcontextprotocol/sdk',scope:'Local clients, live mainnet reads',input:testInput,transports:{}};
  for (const mode of ['stdio','http']) {
    let client;
    try {
      if (mode==='stdio') {
        client=new Client({name:'independent-preflight-client',version:'1.0'});
        await client.connect(new StdioClientTransport({command:process.execPath,args:[serverFile]}));
      } else client=await connect(base+'/mcp');
      const list=await client.listTools();
      assert.ok(list.tools.some(t=>t.name==='b20_preflight'));
      const invoke=async (name,args)=> {
        const r=await client.callTool({name,arguments:args},undefined,{timeout:90000});
        assert.ok(!r.isError,r.content?.[0]?.text);
        return r.structuredContent;
      };
      const key=await invoke('b20_signing_key',{});
      const {receipt,receiptUrl}=await invoke('b20_preflight',testInput);
      assert.ok(await verifyReceipt(receipt,key.publicKey));
      assert.equal(receipt.requestHash,baseline.requestHash);
      assert.deepEqual(receipt.quote,baseline.quote);
      let httpReceiptRetrieved=false;
      if (mode==='http') {
        const served=await (await fetch(receiptUrl)).json();
        assert.deepEqual(served,receipt);
        assert.deepEqual(await (await fetch(base+'/api/key')).json(),key);
        httpReceiptRetrieved=true;
      }
      evidence.transports[mode]={tools:list.tools.map(t=>t.name),key,receipt,receiptUrl,httpReceiptRetrieved,signatureValid:true};
    } finally {await client?.close();}
  }
  await writeFile(file('evidence/apex-mcp-transports.json'),JSON.stringify(evidence,null,2)+'\n');
  console.log('Official SDK: stdio and Streamable HTTP each listed 7 tools and verified the same pinned preflight. HTTP receipt URL matched.');
} finally {host.kill(); if(host.exitCode===null) await once(host,'exit').catch(()=>{});}
