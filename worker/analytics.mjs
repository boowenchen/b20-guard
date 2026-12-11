export const SEASON_START = '2026-11-05T00:00:00.000Z';
// Half-open window ends immediately after the earlier published deadline.
export const SEASON_END = '2026-12-13T00:00:00.000Z';
const DAY = 86_400_000;
const iso = ms => new Date(ms).toISOString();
const date = stamp => stamp.slice(0, 10);
const unique = values => new Set(values).size;
const ratio = (top, bottom) => bottom ? top / bottom : null;
const sources = ['demo', 'replay', 'monitor', 'team', 'unattributed', 'pending', 'retry'];

export const formulas = {
  eligibility: 'Live calls from reviewed external clients qualify. Pending integrations, anonymous use, demos, replays, monitors, team activity and retries are excluded. New anonymous, pending and tagged receipts are available for 24 hours.',
  decisions: 'Count eligible ledger rows in [start, end). Keep the first intent per external client per UTC date. An explicit idempotency key deduplicates a transport retry across dates.',
  distinctDecisions: 'Distinct (integration, client, intentHash) among eligible rows. The intent hash covers asset, quantity and effective policy, excluding the queried block.',
  integrations: 'Distinct reviewed external team IDs among eligible rows.',
  clients: 'Distinct (integration, client) among eligible rows.',
  decisionsPerClient: 'Eligible decisions / distinct external clients. An empty denominator yields null.',
  allowRate: 'ALLOW / (ALLOW + BLOCK) among eligible rows. An empty denominator yields null.',
  dau: 'Distinct eligible clients on the last UTC date in the window, through its end.',
  wau: 'Distinct eligible clients on the final seven UTC dates through the end, including days before a 72-hour window. Starts at the first observed request for this ledger.',
  returningIntegrations: 'External integrations with eligible rows on two or more different UTC dates within the displayed window.',
  assets: 'Distinct symbols in eligible decisions. A preflight records zero product-executed trades.',
  mainnetTransactions: 'Count distinct verified mainnetTxHash values among eligible rows. This read-only endpoint submits zero transactions. Downstream client settlement is unknown.',
  executedVolumeUsd: 'USD filled by this service. Quoted notional is excluded. Downstream client volume is unknown.',
  coverage: 'UTC. Activity before observedSince is unknown. Season ends at 2026-12-13 00:00 UTC exclusive. Exports include eligible and excluded rows up to asOf.'
};

function windowSummary(rows, start, end, observedSince, dailyFloor) {
  const from = Date.parse(start), until = Date.parse(end);
  const last = Math.min(until - 1, Number.MAX_SAFE_INTEGER);
  const dayStart = Math.floor(last / DAY) * DAY;
  const interval = rows.filter(row => row.at >= start && row.at < end);
  const eligible = interval.filter(row => row.eligible && row.source === 'external');
  const fills = new Map();
  for (const row of eligible) {
    if (!/^0x[0-9a-f]{64}$/i.test(row.mainnetTxHash || '')) continue;
    const tx = row.mainnetTxHash.toLowerCase();
    const volume = Number.isFinite(row.executedVolumeUsd) && row.executedVolumeUsd >= 0 ? row.executedVolumeUsd : null;
    fills.set(tx, fills.has(tx) && fills.get(tx) !== volume ? null : volume);
  }
  const volumes = [...fills.values()];
  const active = rows.filter(row => row.eligible && row.source === 'external' && row.at >= dailyFloor && row.at < end);
  const clientId = row => JSON.stringify([row.integration, row.client]);
  const clients = unique(eligible.map(clientId));
  const days = new Map();
  for (const row of eligible) {
    if (!days.has(row.integration)) days.set(row.integration, new Set());
    days.get(row.integration).add(date(row.at));
  }
  const allow = eligible.filter(row => row.verdict === 'ALLOW').length;
  const block = eligible.filter(row => row.verdict === 'BLOCK').length;
  const coverageStart = new Date(Math.max(Date.parse(observedSince), from));
  const span = until - Number(coverageStart);
  const coverageLabel = span <= 0 ? 'No observations in window' : span < 7 * DAY ? 'Observed to date' : 'Observed';
  return {
    start, end, coverageStart: span > 0 ? coverageStart.toISOString() : null, coverageLabel,
    integrations: days.size, clients, decisions: eligible.length,
    distinctDecisions: unique(eligible.map(row => JSON.stringify([clientId(row), row.intentHash]))),
    allow, block, allowRate: ratio(allow, allow + block), decisionsPerClient: ratio(eligible.length, clients),
    dau: unique(active.filter(row => row.at >= iso(dayStart)).map(clientId)),
    wau: unique(active.filter(row => row.at >= iso(dayStart - 6 * DAY)).map(clientId)),
    returningIntegrations: [...days.values()].filter(memberDays => memberDays.size >= 2).length,
    mainnetTransactions: fills.size, executedVolumeUsd: volumes.includes(null) ? null : volumes.reduce((sum,value) => sum + value, 0),
    downstreamTransactions: null, downstreamVolumeUsd: null,
    assets: [...new Set(eligible.map(row => row.symbol))].sort(),
    excluded: Object.fromEntries(sources.map(source => [source, interval.filter(row => row.source === source).length]))
  };
}

export function analyticsReport(rows, asOf, observedSince) {
  const until = Date.parse(asOf);
  const seasonEnd = iso(Math.max(Date.parse(SEASON_START), Math.min(until, Date.parse(SEASON_END))));
  const since = encodeURIComponent(asOf);
  return {
    asOf, observedSince, timezone: 'UTC', integrationDirectory:{reviewed:[],pending:[]},
    windows: {
      season: windowSummary(rows, SEASON_START, seasonEnd, observedSince, SEASON_START),
      last72h: windowSummary(rows, iso(until - 3 * DAY), asOf, observedSince, observedSince)
    },
    formulas, exports: {json: '/api/analytics?format=json&asOf=' + since, csv: '/api/analytics?format=csv&asOf=' + since}
  };
}

export const columns = ['sequence', 'at', 'source', 'originalSource', 'eligible', 'integration', 'client', 'evidenceUrl',
  'symbol', 'quantity', 'verdict', 'reasonCode', 'policyVersion', 'blockNumber', 'blockHash', 'requestHash',
  'intentHash', 'receiptId', 'receiptPath', 'mainnetTxHash', 'executedVolumeUsd'];

export function rowsToCsv(rows) {
  const encode = (value,col) => {
    let raw = value == null ? '' : String(value);
    // Spreadsheet programs interpret a leading operator even in quoted CSV cells.
    if (['integration','client'].includes(col) && /^[=+@-]/.test(raw.trimStart())) raw = "'" + raw;
    return '"' + raw.replaceAll('"', '""') + '"';
  };
  return [columns.join(','), ...rows.map(row => columns.map(col => encode(row[col],col)).join(','))].join('\r\n') + '\r\n';
}
