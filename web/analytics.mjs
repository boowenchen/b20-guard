import { at, site, utc, element, json, hasWorker, definition, safeReceiptUrl, showError } from './view-utils.mjs';

const labels = {
  eligibility:'Eligibility', decisions:'External decisions', distinctDecisions:'Distinct decisions', integrations:'Independent integrations',
  clients:'External clients', decisionsPerClient:'Decisions per client', allowRate:'Allow rate', dau:'Daily active clients', wau:'Weekly active clients',
  returningIntegrations:'Returning integrations', assets:'Assets', mainnetTransactions:'Mainnet transactions', executedVolumeUsd:'Executed volume', coverage:'Coverage'
};
const sources = {demo:'Demo', replay:'Replay', monitor:'Monitoring', team:'Team', unattributed:'Unattributed requests', pending:'Pending integration', retry:'Duplicate or retried requests'};
let report, rows, worker;
function count(value) {
  return value == null ? 'Unknown' : new Intl.NumberFormat('en-US', {maximumFractionDigits:3}).format(value);
}
function draw(which) {
  for (const id of ['season', 'last72h']) at(id).setAttribute('aria-pressed', String(which === id));
  const data = report.windows[which];
  at('integrations').textContent = count(data.integrations);
  at('decisions').textContent = count(data.decisions);
  at('returns').textContent = count(data.returningIntegrations);
  at('rate').textContent = data.allowRate == null ? '—' : (100*data.allowRate).toFixed(1).replace(/\.0$/, '') + '%';
  at('split').textContent = count(data.allow) + ' allow / ' + count(data.block) + ' block';
  at('window-range').textContent = utc(data.start) + ' → ' + utc(data.end);
  at('coverage-range').textContent = data.coverageLabel + (data.coverageStart ? ' · collection from ' + utc(data.coverageStart) : '');
  const detail = at('usage-detail');
  detail.replaceChildren();
  for (const [key, label] of [
    ['clients','Deduplicated clients'], ['distinctDecisions','Distinct decisions'], ['decisionsPerClient','Decisions per client'],
    ['dau','Daily active clients'], ['wau','Weekly active clients'], ['mainnetTransactions','Attributed mainnet transactions'],
    ['executedVolumeUsd','Product-executed volume (USD)'], ['downstreamVolumeUsd','Downstream settled volume (USD)']
  ]) definition(detail, label, count(data[key]));
  definition(detail, 'Assets checked by external clients', Array.isArray(data.assets) ? data.assets.join(', ') || 'None' : 'Unknown');
  const excluded = at('excluded');
  excluded.replaceChildren();
  for (const [source, name] of Object.entries(sources)) definition(excluded, name, count(data.excluded?.[source]));
  const records = rows.filter(row => row.at >= data.start && row.at < data.end);
  at('row-count').textContent = records.length + (records.length === 1 ? ' record' : ' records');
  const tbody = at('ledger-rows');
  tbody.replaceChildren();
  for (const row of records.slice().reverse()) {
    const tr = element('tr');
    const cell = element('td');
    if (row.receiptPath) {
      const anchor = element('a', row.at.replace('T',' ').slice(0,19));
      anchor.href = safeReceiptUrl(row.receiptPath);
      anchor.title = 'Signed decision receipt';
      cell.append(anchor);
    } else { cell.textContent = row.at; }
    tr.append(cell, element('td', row.source), element('td', row.symbol), element('td', row.quantity), element('td', row.verdict), element('td', row.eligible ? 'Yes' : 'Excluded'));
    tbody.append(tr);
  }
  at('empty-ledger').hidden = records.length > 0;
  at('empty-ledger').textContent = 'No decision records in this ledger during the selected window.';
}
async function init() {
  worker = await hasWorker();
  // Use the server's time-bound export so counters and rows always describe one observation.
  const summary = await json(site(worker ? 'api/analytics' : 'data/ledger.json'));
  const download = worker ? await json(safeReceiptUrl(summary.exports.json)) : summary;
  report = download;
  rows = download.rows;
  if (!Array.isArray(rows) || !report.windows?.season || !report.windows?.last72h) throw new Error('Ledger export is incomplete.');
  at('source').textContent = worker ? 'Worker decision ledger' : 'Packaged demo & replay ledger';
  at('asof').textContent = utc(report.asOf);
  for (const status of ['reviewed','pending']) {
    const clients = report.integrationDirectory?.[status] || [];
    const list = at('directory-' + status);
    list.replaceChildren();
    for (const client of clients) {
      definition(list, client.integrationName, client.clientName);
    }
    if (!clients.length) list.append(element('p','No ' + status + ' clients.'));
  }
  at('export-json').href = worker ? safeReceiptUrl(summary.exports.json) : site('data/ledger.json');
  at('export-csv').href = worker ? safeReceiptUrl(summary.exports.csv) : site('data/ledger.csv');
  const formulas = at('formulas');
  if (!worker) definition(formulas, 'Scope', 'This package includes its benchmark and replay receipts. Public Worker requests are recorded in the deployed ledger.');
  for (const [id, formula] of Object.entries(report.formulas)) definition(formulas, labels[id] ?? id, formula);
  for (const id of ['season','last72h']) at(id).addEventListener('click', () => draw(id));
  draw('season');
}
init().catch(showError);
