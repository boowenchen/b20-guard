import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connect} from '../client.mjs';
test('SDK client discovers seven tools, reads registry and rejects malformed inputs',async()=>{
  const client = await connect();
  try {
    const {tools} = await client.listTools();
    assert.equal(tools.length,7);
    assert.ok(tools.every(x=>x.annotations.readOnlyHint));
    const invoke=(name,args)=>client.callTool({name,arguments:args});
    const inspection = await invoke('b20_inspect_token',{symbol:'NVDAc',mode:'snapshot'});
    assert.equal(inspection.structuredContent.token.status,'verified_mainnet');
    const status = await invoke('b20_market_hours_status',{at:'2026-12-25T15:00:00Z'});
    assert.equal(status.structuredContent.reason,'Exchange holiday');
    const result=await invoke('b20_simulate_agent_order',{quantity:'1',quote:'80',reference:'80',cap:'500',spent:'0',
      multiplier:'2',snapshot:'1',feedAgeSeconds:30,maxAgeSeconds:90,maxSpreadBps:50,marketOpen:true,attested:true});
    assert.equal(result.structuredContent.reason,'MULTIPLIER_CHANGED');
    const invalid=await invoke('b20_check_guardrail',{agent:'invalid'});
    assert.equal(invalid.isError,true);
  } finally {await client.close();}
});

