import { canonical, verifyReceipt } from './receipt-format.mjs';
import { at, site, integer, utc, element, json, hasWorker, abbreviate, definition, explorer, safeReceiptUrl, showError } from './view-utils.mjs';

const names = {NVDAc: 'NVIDIA', TSLAc: 'Tesla', AMDc: 'AMD', ANTc: 'Anthropic'};
const cases = [
  ['before', 'Before dividend'],
  ['afterOld', 'Old baseline'],
  ['afterAcknowledged', 'Acknowledged baseline'],
  ['current', 'Benchmark comparison']
];
let bench, replay, trustedKey, isWorker, selected, liveKey;
let selection = 0;
let requestVersion = 0;
let timer;

function toast(text) {
  clearTimeout(timer);
  at('notice').textContent = text;
  at('notice').hidden = false;
  timer = setTimeout(() => { at('notice').hidden = true; }, 2300);
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('Copied'); }
  catch { toast('Clipboard unavailable. Select the text to copy.'); }
}
function tokens(wad) {
  const digits = String(wad).padStart(19, '0');
  return digits.slice(0, -18) + (digits.slice(-18).replace(/0+$/, '') ? '.' + digits.slice(-18).replace(/0+$/, '') : '.0');
}
function reference(link, href, title) {
  link.href = href;
  if (title) link.title = title;
}
function quoteRef(row) {
  return site('receipts/' + row.symbol + '-' + row.quantity + '.json');
}
function caseRef(key) {
  return site('receipts/replay-' + key + '.json');
}
function currentSymbol(receipt) {
  return receipt.quote?.symbol ?? receipt.request?.symbol ?? Object.keys(names).find(symbol =>
    bench.rows.find(row => row.symbol === symbol)?.quote.asset?.toLowerCase() === receipt.asset?.toLowerCase()) ?? 'NVDAc';
}
function requestFor(input, receipt) {
  if (receipt?.request?.symbol && receipt.request.quantity !== undefined) {
    return {symbol:receipt.symbol, quantity:receipt.quantity, blockNumber:receipt.blockNumber, policy:receipt.policy};
  }
  return input;
}
function impact(quote) {
  if (quote.status !== 'QUOTED' || quote.priceImpactBps == null) return '—';
  const n = Number(quote.priceImpactBps);
  return Number.isFinite(n) ? n.toLocaleString('en-US', {maximumFractionDigits: 4}) + ' bp' : 'Unknown';
}
function shortAddress(value) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value || '')) return 'Unknown';
  const a = element('a', abbreviate(value));
  a.href = explorer('address', value);
  a.title = value;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}
function renderRoute(q) {
  const list = at('route-fields');
  list.replaceChildren();
  definition(list, 'Quote type', q.status === 'CONTROLLED' ? 'Fixed experiment input' : q.status);
  definition(list, 'Exact USDC in', q.amountInUsdc ?? 'Unavailable');
  definition(list, 'Price impact', q.priceImpactBps == null ? '—' : q.priceImpactBps + ' bp');
  if (q.status === 'QUOTED') {
    definition(list, 'Pool', shortAddress(q.pool));
    definition(list, 'Quoter', shortAddress(q.quoter));
    definition(list, 'Active liquidity (raw)', q.liquidity ?? 'Unknown');
    definition(list, 'Active / discovered pools', q.activePools + ' / ' + q.poolCount);
    definition(list, 'Mid-price movement', q.midPriceMoveBps + ' bp');
  } else if (q.status === 'NO_ROUTE') {
    definition(list, 'Route result', q.reason);
  }
  if (q.status !== 'CONTROLLED') {
    definition(list, 'NAV per raw token', q.navUsd == null ? 'Unknown' : q.navUsd + ' USD');
    definition(list, 'Share multiplier', q.multiplierWad ? tokens(q.multiplierWad) : 'Unknown');
  }
}
async function showReceipt(receipt, href, origin, key = trustedKey, keyUrl = site('data/public-key.json')) {
  const sequence = ++selection;
  const url = safeReceiptUrl(href);
  selected = {receipt, url};
  for (const id of ['proposed', 'revised']) {
    const button = at(id);
    button.setAttribute('aria-pressed', String(button.dataset.hash === receipt.requestHash));
  }
  at('receipt-origin').textContent = origin;
  at('receipt-verdict').textContent = receipt.verdict;
  at('receipt-verdict').parentElement.dataset.verdict = receipt.verdict;
  at('receipt-reason').textContent = receipt.reasonCode;
  at('receipt-policy').textContent = receipt.policyVersion;
  at('receipt-order').textContent = receipt.quantity + ' ' + currentSymbol(receipt);
  const controlled = receipt.quote.status === 'CONTROLLED';
  at('cost-label').textContent = controlled ? 'Fixed experiment price' : 'Quoted input';
  at('receipt-cost').textContent = receipt.quote.amountInUsdc == null ? receipt.quote.status : receipt.quote.amountInUsdc + ' USDC';
  at('limit-label').textContent = controlled ? 'Policy multiplier' : 'Notional limit';
  at('receipt-limit').textContent = controlled ? tokens(receipt.policy.baselineMultiplierWad) : receipt.policy.maxNotionalUsdc + ' USDC';
  at('receipt-block').textContent = '#' + integer(receipt.blockNumber);
  reference(at('receipt-block'), explorer('block', receipt.blockNumber), receipt.blockHash);
  at('receipt-hash').textContent = abbreviate(receipt.requestHash);
  at('receipt-hash').title = receipt.requestHash;
  reference(at('receipt-download'), url);
  reference(at('receipt-json'), url);
  reference(at('key-link'), keyUrl);
  at('receipt-signature').textContent = 'Checking Ed25519 signature…';
  at('receipt-signature').dataset.valid = 'pending';
  renderRoute(receipt.quote);
  const valid = await verifyReceipt(receipt, key.publicKey);
  if (sequence !== selection) return;
  at('receipt-signature').dataset.valid = String(valid);
  at('receipt-signature').textContent = valid ? 'Ed25519 signature verified' : 'Signature verification failed';
}
function renderMatrix() {
  const body = at('quote-rows');
  for (const row of bench.rows) {
    const tr = element('tr');
    const name = element('td', row.symbol);
    name.append(element('span', names[row.symbol], 'asset-name'));
    const q = row.quote;
    const action = element('button', '↗', 'row-link');
    action.type = 'button';
    action.setAttribute('aria-label', 'Inspect ' + row.quantity + ' ' + row.symbol + ' quote');
    action.addEventListener('click', () => {
      chooseQuote(row);
      at('receipt').scrollIntoView({block: 'center'});
    });
    const link = element('td');
    link.append(action);
    tr.dataset.row = row.symbol + '/' + row.quantity;
    tr.append(name, element('td', row.quantity), element('td', q.status === 'QUOTED' ? q.amountInUsdc : q.status), element('td', impact(q)), link);
    body.append(tr);
  }
}
function chooseQuote(row) {
  ++requestVersion;
  at('asset').value = row.symbol;
  at('quantity').value = row.quantity;
  at('block-mode').value = 'pinned';
  for (const tr of at('quote-rows').children) tr.dataset.active = String(tr.dataset.row === row.symbol + '/' + row.quantity);
  for (const button of at('case-list').children) button.setAttribute('aria-pressed', 'false');
  at('order-status').textContent = 'Saved quote at Base block ' + integer(bench.blockNumber) + '.';
  return showReceipt(row.receipt, quoteRef(row), 'Pinned preflight');
}
function setupProposal() {
  const orders = ['5', '0.1'].map(quantity => bench.rows.find(row => row.symbol === 'TSLAc' && row.quantity === quantity));
  const [proposed, revised] = orders;
  if (proposed?.receipt.reasonCode !== 'NOTIONAL_LIMIT' || revised?.receipt.verdict !== 'ALLOW') {
    throw new Error('The Tesla proposal needs both signed decisions.');
  }
  at('proposal-limit').textContent = proposed.receipt.policy.maxNotionalUsdc + ' USDC';
  for (const [index, id] of ['proposed', 'revised'].entries()) {
    const row = orders[index];
    const {quote, verdict, reasonCode, requestHash} = row.receipt;
    at(id + '-cost').textContent = Number(quote.amountInUsdc).toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2}) + ' USDC';
    at(id + '-verdict').textContent = verdict;
    at(id + '-reason').textContent = reasonCode;
    const button = at(id);
    button.dataset.hash = requestHash;
    button.dataset.verdict = verdict;
    button.disabled = false;
    button.setAttribute('aria-controls', 'receipt');
    button.addEventListener('click', async () => {
      await chooseQuote(row);
      if (matchMedia('(max-width:650px)').matches) at('receipt').scrollIntoView({block:'start'});
    });
  }
  return proposed;
}
function openCase(key, scroll = false) {
  ++requestVersion;
  const receipt = replay[key];
  for (const button of at('case-list').children) button.setAttribute('aria-pressed', String(key === button.dataset.case));
  for (const tr of at('quote-rows').children) tr.dataset.active = 'false';
  if (scroll) at('receipt').scrollIntoView({block: 'center'});
  return showReceipt(receipt, caseRef(key), key === 'current' ? 'Pinned preflight' : 'Historical replay');
}
async function recalculateReplay() {
  const historical = [replay.before, replay.afterOld, replay.afterAcknowledged];
  const [first, changed, acknowledged] = historical;
  if (first.blockNumber + 1 !== changed.blockNumber || canonical(changed.quote) !== canonical(acknowledged.quote)) {
    throw new Error('Historical block inputs do not match.');
  }
  const fixedInputs = ({quote, policy}) => {
    const {baselineMultiplierWad, ...controls} = policy;
    return canonical([quote.asset, quote.quantity, quote.status, quote.amountInUsdc, controls]);
  };
  for (const receipt of historical) {
    if (fixedInputs(receipt) !== fixedInputs(first) || receipt.quote.status !== 'CONTROLLED') throw new Error('Experiment controls changed.');
    const {multiplierWad, registryMultiplierWad, oraclePaused} = receipt.quote;
    let reason = 'PASS';
    if (oraclePaused || BigInt(multiplierWad) === 0n || BigInt(registryMultiplierWad) === 0n) reason = 'SOURCE_UNAVAILABLE';
    else if (multiplierWad !== registryMultiplierWad || multiplierWad !== receipt.policy.baselineMultiplierWad) reason = 'MULTIPLIER_CHANGED';
    if (receipt.reasonCode !== reason || receipt.verdict !== (reason === 'PASS' ? 'ALLOW' : 'BLOCK')) throw new Error('Historical verdict mismatch.');
  }
  const signatures = await Promise.all([...historical, replay.current].map(receipt => verifyReceipt(receipt, trustedKey.publicKey)));
  if (!signatures.every(Boolean)) throw new Error('Replay signature mismatch.');
}
function setupReplay() {
  at('delta').textContent = '+' + Number(replay.deltaBps).toFixed(4) + ' bp';
  at('old-value').textContent = tokens(replay.oldMultiplierWad);
  at('new-value').textContent = tokens(replay.newMultiplierWad);
  at('old-block').textContent = '#' + integer(replay.before.blockNumber);
  at('new-block').textContent = '#' + integer(replay.afterOld.blockNumber);
  reference(at('event-link'), explorer('tx', replay.transactionHash), replay.transactionHash);
  if (new URL(replay.issuerNotice).origin === 'https://api.coinbase.com') reference(at('notice-link'), replay.issuerNotice);
  at('chart').setAttribute('aria-label', 'Token multiplier increased from ' + tokens(replay.oldMultiplierWad) + ' to ' + tokens(replay.newMultiplierWad) + ' in Base block ' + replay.afterOld.blockNumber);
  const list = at('case-list');
  for (const [key, name] of cases) {
    const receipt = replay[key];
    const button = element('button', null, 'case');
    button.type = 'button';
    button.dataset.case = key;
    button.setAttribute('aria-pressed', 'false');
    const verdict = element('span', receipt.verdict, 'case-verdict');
    verdict.dataset.v = receipt.verdict;
    button.append(element('span', name, 'case-name'), verdict, element('small', '#' + integer(receipt.blockNumber)), element('small', receipt.reasonCode));
    button.addEventListener('click', () => openCase(key, true));
    list.append(button);
  }
  at('current-note').textContent = 'Three historical decisions recalculated · four Ed25519 signatures verified. The benchmark uses a real USDC quote and the full policy at block ' + integer(replay.current.blockNumber) + '.';
  at('run-replay').disabled = false;
  at('run-replay').addEventListener('click', async () => {
    try { await recalculateReplay(); } catch (error) { showError(error); return; }
    at('replay-results').hidden = false;
    at('run-replay').setAttribute('aria-expanded', 'true');
    await openCase('afterOld');
    at('results-heading').focus({preventScroll:true});
    at('replay-results').scrollIntoView({block:'nearest'});
  });
}
function inputState() {
  const symbol = at('asset').value;
  const quantity = at('quantity').value.trim();
  const pinned = at('block-mode').value === 'pinned';
  const row = pinned && bench.rows.find(r => r.symbol === symbol && Number(r.quantity) === Number(quantity));
  const input = row ? requestFor({symbol, quantity, blockNumber: bench.blockNumber}, row.receipt) : {symbol, quantity};
  if (pinned) input.blockNumber = bench.blockNumber;
  return {input, row, pinned};
}
async function runOrder(event) {
  event.preventDefault();
  const sequence = ++requestVersion;
  const {input, row, pinned} = inputState();
  if (row) {
    await chooseQuote(row);
    at('receipt').scrollIntoView({block: 'center'});
    return;
  }
  if (!isWorker) {
    at('order-status').textContent = 'The standalone package includes 0.1 and 5 tokens per asset. Custom sizes are available on the Worker.';
    return;
  }
  at('check-order').disabled = true;
  at('order-status').textContent = 'Reading the quoter and signing the decision…';
  try {
    const reply = await json(site('api/receipt'), {method:'POST', headers:{'Content-Type':'application/json', 'X-B20-Source':'demo'}, body:JSON.stringify(input)});
    liveKey ??= await json(site('api/key'));
    if (sequence !== requestVersion) return;
    await showReceipt(reply.receipt, reply.receiptUrl, pinned ? 'Block preflight' : 'Latest preflight', liveKey, site('api/key'));
    for (const tr of at('quote-rows').children) tr.dataset.active = 'false';
    at('order-status').textContent = 'Receipt issued for Base block ' + integer(reply.receipt.blockNumber) + '. Console use is classified as ' + (reply.classification?.source ?? reply.classification ?? 'demo') + '.';
    at('receipt').scrollIntoView({block: 'center'});
  } catch (error) {
    if (sequence === requestVersion) at('order-status').textContent = 'Preflight unavailable. ' + error.message;
  } finally {
    at('check-order').disabled = false;
  }
}
async function init() {
  [bench, replay, trustedKey, isWorker] = await Promise.all([json(site('data/benchmark.json')), json(site('data/replay.json')), json(site('data/public-key.json')), hasWorker()]);
  if (bench.rows.length !== 8 || !bench.rows.every(r => r.receipt && r.quote.blockNumber === bench.blockNumber)) throw new Error('Incomplete single-block quote evidence.');
  at('stamp-block').textContent = 'Block ' + integer(bench.blockNumber);
  reference(at('stamp-block'), explorer('block', bench.blockNumber), bench.blockHash);
  at('stamp-time').textContent = 'Block time ' + utc(bench.blockTime);
  at('stamp-time').dateTime = bench.blockTime;
  at('stamp-time').title = 'Captured ' + utc(bench.observedAt);
  at('benchmark-meta').textContent = bench.rows.length + ' sizes · ' + (Array.isArray(bench.providers) ? bench.providers.length : Object.keys(bench.providers).length) + ' RPC providers · block ' + integer(bench.blockNumber);
  setupReplay();
  renderMatrix();
  await chooseQuote(setupProposal());
  at('block-mode').querySelector('[value="latest"]').disabled = !isWorker;
  at('mcp-endpoint').textContent = isWorker ? site('mcp').href : 'Endpoint path /mcp';
  at('check-order').disabled = false;
  at('copy-request').disabled = false;
  at('order-form').addEventListener('input', () => { ++requestVersion; });
  at('order-form').addEventListener('submit', runOrder);
  at('copy-url').addEventListener('click', () => copy(selected.url.href));
  at('copy-request').addEventListener('click', () => copy(JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'b20_preflight', arguments:inputState().input}}, null, 2)));
}
init().catch(showError);
