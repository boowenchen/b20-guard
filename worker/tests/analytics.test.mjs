import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyticsReport, rowsToCsv} from '../analytics.mjs';

// Deliberately synthetic UTC dates. These rows never enter the service ledger.
const at = stamp => '2026-12-' + stamp + ':00.000Z';
const asOf = at('10T09:00'), since = at('02T17:00');
function event(stamp, integration, client, intentHash, verdict = 'ALLOW', source = 'external') {
  return {at:at(stamp), source, eligible:source === 'external', integration, client, intentHash, verdict, symbol:'NVDAc'};
}
test('season, rolling 72 hours, UTC returns, DAU/WAU and policy intent dedupe', () => {
  const rows = [
    event('03T16:00','c','desk','d'), event('05T16:00','b','desk','x'),
    event('07T08:59','a','desk','prior'), event('07T09:00','a','desk','x'),
    event('09T01:00','a','desk','x'), event('10T08:20','a','mobile','y','BLOCK'),
    event('10T08:30','c','desk','z','BLOCK','retry'), event('10T09:00','a','desk','cutoff')
  ];
  const report = analyticsReport(rows, asOf, since);
  const rolling = report.windows.last72h, season = report.windows.season;
  assert.deepEqual([rolling.decisions,rolling.distinctDecisions,rolling.allow,rolling.block], [3,2,2,1]);
  assert.deepEqual([rolling.clients,rolling.integrations,rolling.dau,rolling.wau,rolling.returningIntegrations], [2,1,1,3,1]);
  assert.equal(rolling.decisionsPerClient,1.5);
  assert.equal(rolling.excluded.retry,1);
  assert.deepEqual([season.decisions,season.integrations,season.clients], [6,3,4]);
  assert.deepEqual(rolling.assets,['NVDAc']);
});
test('excluded requests never inflate external counts or market volume', () => {
  const sources = ['demo','team','replay','unattributed','monitor','retry'];
  const records = sources.map(source => event('08T13:00',null,null,'x','ALLOW',source));
  const {season,last72h} = analyticsReport(records, asOf, at('08T10:00')).windows;
  for (const w of [season,last72h]) {
    assert.equal(w.decisions,0); assert.equal(w.integrations,0); assert.equal(w.allowRate,null);
    assert.equal(w.decisionsPerClient,null); assert.equal(w.downstreamVolumeUsd,null);
    assert.equal(w.executedVolumeUsd,0); assert.equal(w.mainnetTransactions,0);
    assert.equal(w.coverageLabel,'Observed to date');
    for (const source of sources) assert.equal(w.excluded[source],1);
  }
});
test('season stops before the earliest deadline; recent observations can extend beyond it', () => {
  const r = analyticsReport([event('13T00:00','a','desk','d')],at('14T00:00'),since);
  assert.equal(r.windows.season.decisions, 0); assert.equal(r.windows.last72h.decisions, 1);
});
test('CSV preserves rows, quotes and nullable values', () => {
  const csv = rowsToCsv([{sequence:1, source:'demo', integration:'@Team', reasonCode:'A,"B"'}]);
  assert.match(csv,/sequence,at,source,/);
  assert.match(csv,/"A,""B"""/);
  assert.match(csv,/"'@Team"/);
  assert.equal(csv.split('\r\n').length,3);
});
test('verified transaction references are counted once and quoted notional never becomes volume', () => {
  const tx = '0x' + 'ab'.repeat(32);
  const rows = ['09T00:00','10T07:00'].map(stamp=>({
    ...event(stamp,'fixture','desk',stamp), mainnetTxHash:tx, executedVolumeUsd:0
  }));
  const {last72h} = analyticsReport(rows, asOf, since).windows;
  assert.equal(last72h.mainnetTransactions,1); assert.equal(last72h.executedVolumeUsd,0);
});
