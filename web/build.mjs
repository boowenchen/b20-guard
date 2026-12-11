import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyReceipt, hashDocument } from '../mcp-server/receipt-format.mjs';
import { analyticsReport, rowsToCsv } from '../worker/analytics.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
const source = file => path.resolve(root, file);
const readJson = async file => JSON.parse(await readFile(source(file), 'utf8'));
const files = {
  'index.html':'index.html', 'lab.html':'lab.html', 'style.css':'style.css', 'app.mjs':'app.mjs',
  'core.mjs':'../mcp-server/core.mjs', 'b20_registry.json':'../data/b20_registry.json',
  'receipt-format.mjs':'../mcp-server/receipt-format.mjs', 'desk.css':'desk.css', 'desk.mjs':'desk.mjs',
  'view-utils.mjs':'view-utils.mjs', 'analytics.mjs':'analytics.mjs', 'analytics/index.html':'analytics/index.html',
  'data/benchmark.json':'../evidence/apex-benchmark.json', 'data/replay.json':'../evidence/apex-replay.json',
  'data/public-key.json':'../evidence/apex-public-key.json',
  'data/replay-kit.zip':'../evidence/replay-kit.zip'
};
const [benchmark, replay, issuerKey] = await Promise.all(['data/benchmark.json','data/replay.json','data/public-key.json'].map(name => readJson(files[name])));
if (benchmark.chainId !== 8453 || benchmark.rows.length !== 8) throw new Error('Expected the four-asset Base quote benchmark.');
for (const name of ['data','receipts','analytics']) await mkdir(path.join(dist, name), {recursive:true});
const artifacts = [];
for (const row of benchmark.rows) {
  if (!['NVDAc','TSLAc','AMDc','ANTc'].includes(row.symbol) || !['0.1','5'].includes(row.quantity) ||
      row.receipt.blockHash !== benchmark.blockHash || row.quote.blockHash !== benchmark.blockHash) throw new Error('Unbound quote matrix row.');
  artifacts.push({name:row.symbol + '-' + row.quantity, symbol:row.symbol, receipt:row.receipt, source:'demo', observedAt:benchmark.observedAt});
}
for (const key of ['before','afterOld','afterAcknowledged','current']) {
  artifacts.push({name:'replay-' + key, symbol:'NVDAc', receipt:replay[key], source:key === 'current' ? 'demo' : 'replay', observedAt:replay.observedAt || benchmark.observedAt});
}
const writeJson = (name, value) => writeFile(path.join(dist, name), JSON.stringify(value, null, 2) + '\n');
const rows = [];
const ids = new Set();
for (const item of artifacts) {
  const {receipt, name} = item;
  if (!await verifyReceipt(receipt, issuerKey.publicKey)) throw new Error('Signed receipt did not verify for ' + name);
  const id = await hashDocument(receipt);
  const receiptPath = 'receipts/' + name + '.json';
  await writeJson(receiptPath, receipt);
  if (ids.has(id)) continue;
  ids.add(id);
  rows.push({
    sequence:rows.length+1, at:new Date(item.observedAt).toISOString(), source:item.source, originalSource:item.source, eligible:false,
    integration:null, client:null, evidenceUrl:null, symbol:item.symbol, quantity:receipt.quantity, verdict:receipt.verdict,
    reasonCode:receipt.reasonCode, policyVersion:receipt.policyVersion, blockNumber:receipt.blockNumber, blockHash:receipt.blockHash,
    requestHash:receipt.requestHash, intentHash:null, receiptId:id, receiptPath, mainnetTxHash:null, executedVolumeUsd:0
  });
}
const stamps = rows.map(row => Date.parse(row.at));
const asOf = new Date(Math.max(...stamps) + 1).toISOString();
const first = new Date(Math.min(...stamps)).toISOString();
const report = analyticsReport(rows, asOf, first);
report.exports = {json:'data/ledger.json', csv:'data/ledger.csv'};
await writeJson('data/ledger.json', {...report, scope:'packaged-evidence', rows});
await writeFile(path.join(dist, 'data/ledger.csv'), rowsToCsv(rows));
for (const [name, file] of Object.entries(files)) await copyFile(source(file), path.join(dist, name));
console.log('Built decision desk and analytics with ' + benchmark.rows.length + ' pinned quotes and ' + artifacts.length + ' verified receipt links.');
