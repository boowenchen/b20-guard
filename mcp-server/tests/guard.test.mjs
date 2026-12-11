import {test} from 'node:test';
import assert from 'node:assert/strict';
import {evaluateScenario,marketHours,units} from '../core.mjs';
const scenario = {quantity:'1',quote:'100',reference:'100',cap:'200',spent:'100',snapshot:'1',multiplier:'1',
  maxAgeSeconds:60,feedAgeSeconds:60,marketOpen:true,attested:true,maxSpreadBps:100};
const check = values=>evaluateScenario({...scenario,...values});
test('reason precedence, strict multiplier and full UTC daily budget',()=>{
  for(const [patch,code] of [[{},0],[{breaker:true,attested:false},1],[{cap:'0'},2],[{attested:false},3],[{allowed:false},4],
    [{quantity:'0'},5],[{sourceAvailable:false},6],[{multiplier:'1.000000000000000001'},7],[{marketOpen:false},8],
    [{feedAgeSeconds:61},9],[{feedAgeSeconds:-1},9],[{feedInSession:false},9],[{quote:'98.99999999'},10],
    [{quantity:'1.000000000000000001'},11]]) assert.equal(check(patch).code,code);
  assert.equal(check({quote:'99'}).notionalUsd,'100');
  assert.equal(check({quantity:'0.000000000000000001'}).notionalUsd,'0.00000001');
  assert.equal(check({quote:'102'}).notionalUsd,'102');
  assert.equal(check({spent:'201'}).remainingUsd,'0');
  assert.throws(()=>units('1e24',18));
  assert.throws(()=>check({marketOpen:'false'}));
});
test('regular session respects DST, early closes, calendar expiry and holiday',()=>{
  for(const [timestamp,expected] of [['2026-03-06T14:29:59Z','closed'],['2026-03-09T13:30:00Z','open'],
    ['2026-11-27T17:59:59Z','open'],['2026-11-27T18:00:00Z','closed'],['2026-12-24T18:00:00Z','closed'],
    ['2026-12-25T15:00:00Z','closed'],['2026-12-12T15:00:00Z','closed'],['2027-01-04T16:00:00Z','calendar_unavailable']])
    assert.equal(marketHours(new Date(timestamp)).status,expected);
});
export {scenario};

