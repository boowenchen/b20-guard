import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {resolve,join} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {connect} from '../client.mjs';
import {rpc,formatUnits} from '../core.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const exec=promisify(execFile);
async function freePort(){
  const socket=createServer();
  socket.listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  return port;
}
async function ready(child,probe){
  for(let i=0;i<100;i++){
    if(child.exitCode!==null) throw Error('Child exited: '+child.exitCode);
    try {if(await probe()) return;} catch {}
    await sleep(120);
  }
  throw Error('Local service did not start');
}
const port=await freePort(), url='http://127.0.0.1:'+port;
const anvilPath=process.env.ANVIL_BIN || join(homedir(),'.foundry','bin',process.platform==='win32'?'anvil.exe':'anvil');
const anvil=spawn(anvilPath,['--silent','--port',String(port),'--chain-id','31337'],{stdio:'ignore',windowsHide:true});
let http,client;
try {
  await ready(anvil,async()=>await rpc(url,'eth_chainId',[])==='0x7a69');
  const {stdout}=await exec('python',[resolve(root,'contracts/script/local_demo.py'),'--rpc',url],{windowsHide:true,timeout:60000});
  const seed=JSON.parse(stdout);
  assert.ok(seed.checks.includes('RECORDED'));
  const mcpPort=await freePort(), endpoint='http://127.0.0.1:'+mcpPort+'/mcp';
  http=spawn(process.execPath,[resolve(root,'mcp-server/server.ts'),'--http','--port',String(mcpPort)],{
    env:{...process.env,B20_GUARD_RPC:url,B20_GUARD_CHAIN_ID:'31337',B20_GUARD:seed.guard},stdio:'ignore',windowsHide:true});
  await ready(http,async()=>(await fetch(endpoint,{signal:AbortSignal.timeout(1500)})).status===405);
  client=await connect(endpoint);
  const listed=await client.listTools();
  assert.equal(listed.tools.length,7);
  const invoke=async (name,args)=>{
    const result=await client.callTool({name,arguments:args});
    assert.ok(!result.isError,JSON.stringify(result.content));
    return result.structuredContent;
  };
  const args={agent:seed.agent,token:seed.token,quantity:formatUnits(seed.quantityE18,18),quote:formatUnits(seed.quotePriceE8,8)};
  const pass=await invoke('b20_check_guardrail',args);
  const wide=await invoke('b20_check_guardrail',{...args,quote:'120'});
  const cap=await invoke('b20_check_guardrail',{...args,quantity:'11'});
  assert.deepEqual([pass.reason,wide.reason,cap.reason],['PASS','SPREAD_EXCEEDED','DAILY_LIMIT']);
  assert.equal(pass.remainingUsd,'1000');
  const simulation=await invoke('b20_simulate_agent_order',{quantity:'1',quote:'120',reference:'100',cap:'1000',spent:'0',feedAgeSeconds:0,maxAgeSeconds:60,maxSpreadBps:50,multiplier:'1',snapshot:'1',marketOpen:true,attested:true});
  for(const key of ['reason','notionalUsd','remainingUsd']) assert.equal(simulation[key],wide[key]);
  const live=await invoke('b20_inspect_token',{symbol:'NVDAc',mode:'live'});
  assert.equal(live.chainId,8453);
  assert.ok(BigInt(live.multiplierRaw)>0n);
  const session=await invoke('b20_market_hours_status',{at:'2026-12-24T18:00:00Z'});
  assert.equal(session.reason,'Early close');
  console.log(JSON.stringify({transport:'SDK Streamable HTTP',tools:listed.tools.length,localChainId:seed.chainId,
    localDeployGasUsed:seed.guardDeployGasUsed,localIntentGasUsed:seed.recordIntentGasUsed,localChecks:seed.checks,
    mcpVerdicts:[pass.reason,wide.reason,cap.reason],spreadScenarioMatchesContract:true,holidayTest:session.reason,
    live:{symbol:live.symbol,chainId:live.chainId,block:live.blockNumber,address:live.address,multiplier:live.multiplierRaw,feed:live.feed}},null,2));
} finally {
  await client?.close();
  http?.kill(); anvil.kill();
}

