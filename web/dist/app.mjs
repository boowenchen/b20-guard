import { BASE_RPC, evaluateScenario, inspectToken, marketHours, rpc } from './core.mjs';

const el = id => document.getElementById(id);
const integer = new Intl.NumberFormat('en-US');
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short'
});
const stamp = value => new Date(Number(value) * 1000).toISOString().slice(0,19).replace('T',' ') + ' UTC';
const usd = value => value === '' ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(Number(value));
const node = (tag, value, cls) => {
  const result = document.createElement(tag);
  if (value !== undefined) result.textContent = value;
  if (cls) result.className = cls;
  return result;
};
let registry;
let selected;
let inspection = null;
let inspectionState = 'snapshot';
let selectRevision = 0;
let editedNav = false;
let editedMultiplier = false;
const readings = new Map();

function renderClock() {
  const now = new Date();
  el('clock').textContent = clock.format(now);
  el('clock').dateTime = now.toISOString();
  const session = marketHours(now);
  el('session').textContent = session.status === 'calendar_unavailable' ? 'Unknown' : session.open ? 'Open' : 'Closed';
  el('session-note').textContent = session.reason?.replaceAll('_', ' ') || 'New York regular hours';
}

async function refreshNetwork() {
  const refresh = el('refresh');
  refresh.disabled = true;
  el('head-note').textContent = 'Reading Base RPC…';
  el('history').replaceChildren();
  el('util').textContent = '—';
  el('util-note').textContent = 'Reading block history…';
  try {
    if (BigInt(await rpc(BASE_RPC,'eth_chainId', [])) !== 8453n) throw new Error('Wrong chain');
    const block = await rpc(BASE_RPC,'eth_blockNumber', []);
    el('head').textContent = integer.format(BigInt(block));
    el('head-note').textContent = 'Read ' + new Date().toISOString().slice(11,19) + ' UTC';
    try {
      const {gasUsedRatio} = await rpc(BASE_RPC,'eth_feeHistory', ['0x18',block,[]]);
      if (!Array.isArray(gasUsedRatio) || !gasUsedRatio.length || !gasUsedRatio.every(v => Number.isFinite(v) && v >= 0 && v <= 1)) throw new Error('Invalid history');
      el('util').textContent = (100 * gasUsedRatio.reduce((a,b)=>a+b,0) / gasUsedRatio.length).toFixed(1) + '%';
      const peak = Math.max(...gasUsedRatio, .01);
      for (const usage of gasUsedRatio) {
        const bar = node('i');
        bar.style.height = Math.max(2, usage / peak * 100) + '%';
        el('history').append(bar);
      }
      el('util-note').textContent = gasUsedRatio.length + '-block average';
    } catch {
      el('util-note').textContent = 'Block history unavailable';
    }
  } catch {
    el('head').textContent = 'Unavailable';
    el('head-note').textContent = 'Public RPC unavailable';
    el('util-note').textContent = 'Public RPC unavailable';
  } finally { refresh.disabled = false; }
}

function formatUnits(raw, decimals, digits = 7) {
  if (raw == null || decimals == null) return '—';
  const full = String(raw).padStart(decimals + 1, '0');
  if (!decimals) return full;
  const fraction = full.slice(-decimals).slice(0,digits).replace(/0+$/, '');
  return (full.slice(0,-decimals) || '0') + (fraction ? '.' + fraction : '');
}

function registryMarkup() {
  const verifiedCount = registry.tokens.filter(t => t.status === 'verified_mainnet').length;
  el('coverage').textContent = verifiedCount + ' / ' + registry.tokens.length;
  el('coverage-note').textContent = 'Verified contracts / tracked';
  el('asset-count').textContent = registry.tokens.length + ' instruments';
  const rows = [], options = [];
  for (const token of registry.tokens) {
    const row = node('button', undefined, 'asset-row');
    row.type = 'button'; row.dataset.symbol = token.symbol;
    row.setAttribute('aria-label','Inspect ' + token.symbol);
    row.setAttribute('aria-pressed','false');
    const cell = node('span',undefined,'asset-cell');
    const mono = node('span',token.symbol[0], 'symbol-icon'); mono.ariaHidden = 'true';
    cell.append(mono);
    const identity = node('span');
    identity.append(node('span',token.symbol,'symbol-name'),node('span',token.name,'underlying'));
    cell.append(identity);
    const verified = token.status === 'verified_mainnet';
    const value = node('span',undefined,'token-mult');
    value.textContent = token.multiplierWad == null ? '—' : formatUnits(token.multiplierWad,18) + '×';
    value.title = token.multiplierWad == null ? 'Unavailable' : 'Registry snapshot · ' + token.multiplierWad + ' WAD';
    row.append(cell,value,node('span',verified ? 'Verified' : 'Mock', 'source-state' + (verified ? ' verified' : '')));
    row.addEventListener('click', () => { el('symbol').value = token.symbol; selectAsset(token.symbol); resetVerdict(); });
    rows.push(row);
    const option = node('option',token.symbol + (verified ? '' : ' · mock')); option.value = token.symbol; options.push(option);
  }
  el('assets').replaceChildren(...rows); el('symbol').replaceChildren(...options);
}

function safeLink(label, url) {
  const link = node('a',label);
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') return node('span',label);
  link.href = parsed.href;
  link.target = '_blank'; link.rel = 'noopener noreferrer';
  return link;
}
const onChain = address => safeLink(address,'https://basescan.org/address/' + address);
function dataRow(list, key, value) {
  const term = node('dt',key), field = node('dd');
  if (value instanceof Node) field.append(value); else field.textContent = value;
  list.append(term,field);
}

function renderDetails() {
  const token = selected;
  const header = node('div',undefined,'asset-title');
  const phase = {live:'Live RPC',snapshot:'Registry snapshot',loading:'Reading live RPC…',offline:'RPC unavailable · snapshot'};
  header.append(node('h3',token.symbol + ' record'),node('span',phase[inspectionState]));
  const list = node('dl',undefined,'kv');
  dataRow(list,'Contract',token.address ? onChain(token.address) : 'Unpublished · mock only');
  const raw = inspection?.multiplierRaw ?? token.multiplierWad;
  dataRow(list,'Multiplier',raw == null ? 'Unavailable' : formatUnits(raw,18,18)+'×');
  const feed = inspection ? inspection.feed : token.feed;
  dataRow(list,'Oracle',feed?.answer != null ? '$' + formatUnits(feed.answer,feed.decimals) + ' · ' + stamp(feed.updatedAt) : 'Unverified');
  if (token.pools?.length) {
    const pools = node('details',undefined,'pools');
    const active = token.pools.filter(p=>BigInt(p.liquidity) > 0n).length;
    pools.append(node('summary',token.pools.length + ' verified · ' + active + ' with active liquidity'));
    pools.append(safeLink('Pool snapshot · block #' + integer.format(registry.block.number),'https://basescan.org/block/'+registry.block.number));
    for (const pool of token.pools) {
      const label = pool.venue + ' / '+pool.quoteSymbol+' · tick '+pool.tickSpacing+' · '+pool.address.slice(0,7)+'…'+pool.address.slice(-4);
      pools.append(safeLink(label + ' ↗','https://basescan.org/address/'+pool.address));
    }
    dataRow(list,'DEX pools',pools);
  } else dataRow(list,'DEX pool','Unverified');
  const block = inspection?.blockNumber ?? registry.block?.number;
  if (block != null && token.address) dataRow(list,'Data block',safeLink('#' + integer.format(Number(block)) + ' ↗','https://basescan.org/block/'+block));
  if (token.sources?.length) dataRow(list,'Source',safeLink('Asset documentation ↗',token.sources[0]));
  el('asset-detail').replaceChildren(header,list);
}

function seedModel() {
  const previous = [el('reference').value,el('base-multiplier').value].join('/');
  const feed = inspection?.feed ?? selected.feed;
  const raw = el('scenario').value === 'observed' ? selected.multiplierWad : inspection?.multiplierRaw ?? selected.multiplierWad;
  const live = inspection?.feed != null;
  if (!editedNav) el('reference').value = feed?.answer == null ? '' : formatUnits(feed.answer,feed.decimals,8);
  if (!editedMultiplier) el('base-multiplier').value = raw == null ? '' : formatUnits(raw,18,18);
  const notes = [];
  if (editedNav) notes.push(el('scenario').value === 'observed' ? 'Custom quote' : 'Custom NAV');
  else if (feed?.answer != null) notes.push((live ? 'RPC' : 'Registry') + ' NAV · ' + stamp(feed.updatedAt));
  else notes.push('NAV unavailable · enter a model price');
  if (editedMultiplier) notes.push('Custom multiplier');
  else if (raw != null) notes.push('Multiplier at block #' + integer.format(el('scenario').value === 'observed' ? registry.block.number : inspection?.blockNumber ?? registry.block.number));
  else notes.push('Set a baseline in scenario parameters');
  el('model-source').textContent = notes.join(' · ');
  if (previous !== [el('reference').value,el('base-multiplier').value].join('/')) resetVerdict();
  else showParameters();
}

async function selectAsset(symbol, force = false) {
  const revision = ++selectRevision;
  selected = registry.tokens.find(t => t.symbol === symbol);
  inspection = null;
  editedNav = false; editedMultiplier = false;
  for (const row of el('assets').children) row.setAttribute('aria-pressed',String(row.dataset.symbol === symbol));
  inspectionState = selected.status === 'verified_mainnet' ? 'loading' : 'snapshot';
  renderDetails();
  seedModel();
  if (inspectionState !== 'loading') return;
  try {
    const cached = readings.get(symbol);
    const live = !force && cached && Date.now() - cached.observed < 30000 ? cached.live : await inspectToken(registry,symbol);
    if (revision !== selectRevision) return;
    if (live.blockNumber == null || live.multiplierRaw == null) throw new Error('Live fields unavailable');
    if (live !== cached?.live) readings.set(symbol,{observed:Date.now(),live});
    inspection = live; inspectionState = 'live';
  } catch {
    if (revision !== selectRevision) return;
    inspectionState = 'offline';
  }
  renderDetails();
  seedModel();
}

function scenarioInput() {
  const scenario = el('scenario').value;
  const price = el('reference').value;
  // Keep the example quote identical to the entered reference except in the spread scenario.
  let quote = price;
  if (scenario === 'spread' && /^\d+(\.\d{1,8})?$/.test(price) && price.length < 35) {
    const [whole,fraction = ''] = price.split('.');
    const fixed = BigInt(whole + fraction.padEnd(8,'0'));
    quote = formatUnits((fixed * 105n + 99n) / 100n,8,8);
  }
  const snapshot = el('base-multiplier').value.trim();
  let multiplier = snapshot;
  if (scenario === 'split' && /^\d+(\.\d{1,18})?$/.test(snapshot) && snapshot.length <= 60) {
    const [whole,fraction = ''] = snapshot.split('.');
    multiplier = formatUnits(BigInt(whole + fraction.padEnd(18,'0')) * 2n,18,18);
  }
  const input = {
    quantity:el('quantity').value, quote, reference:price,
    cap:'5000',spent:'0',feedAgeSeconds:scenario === 'stale' ? 1800 : 10,maxAgeSeconds:60,
    maxSpreadBps:50,multiplier,snapshot,
    marketOpen:scenario !== 'closed',attested:el('attested').checked,allowed:true,breaker:false
  };
  if (scenario === 'observed') {
    const now = new Date();
    const session = marketHours(now);
    const feed = inspection?.feed;
    const blockAge = inspection ? Math.floor(now.getTime()/1000) - Number(inspection.blockTimestamp) : null;
    input.sourceIssue = !inspection ? 'live RPC required'
      : !feed ? 'live NAV unavailable'
      : inspection.oraclePaused ? 'oracle paused'
      : inspection.multiplierRaw == null || inspection.registryMultiplierRaw == null ? 'multiplier unavailable'
      : blockAge < -15 || blockAge > 60 ? 'RPC timestamp outside clock window' : '';
    input.sourceAvailable = input.sourceIssue === '';
    input.blockAgeSeconds = blockAge;
    input.marketOpen = session.open;
    input.reference = feed ? formatUnits(feed.answer,feed.decimals,8) : price;
    input.multiplier = inspection?.multiplierRaw != null ? formatUnits(inspection.multiplierRaw,18,18) : '0';
    input.snapshot = snapshot || '0';
    if (inspection?.registryMultiplierRaw != null) input.oracleMultiplier = formatUnits(inspection.registryMultiplierRaw,18,18);
    input.feedAgeSeconds = feed ? Number(inspection.blockTimestamp) - Number(feed.updatedAt) : -1;
    input.feedInSession = false;
    if (feed) {
      const feedSession = marketHours(new Date(Number(feed.updatedAt)*1000));
      input.feedInSession = feedSession.open && feedSession.easternDate === session.easternDate;
    }
  }
  return input;
}

function showParameters() {
  const s = scenarioInput();
  const list = el('assumptions'); list.replaceChildren();
  el('price-label').textContent = el('scenario').value === 'observed' ? 'Order quote' : 'Model NAV';
  for (const [label,value] of [
    ['Model quote',usd(s.quote)],['Reference NAV',usd(s.reference)],['Daily allowance',usd(s.cap)],['Already spent',usd(s.spent)],
    ['Oracle age / limit',(s.feedAgeSeconds < 0 ? 'Unknown' : s.feedAgeSeconds+'s')+' / '+s.maxAgeSeconds+'s'],
    ['Spread limit',s.maxSpreadBps+' bps'],['Multiplier / snapshot',s.multiplier+'× / '+s.snapshot+'×'],
    ['Model session',s.marketOpen ? 'Open' : 'Closed']
  ]) dataRow(list,label,value);
  if (s.oracleMultiplier) dataRow(list,'Oracle registry multiplier',s.oracleMultiplier+'×');
  if ('blockAgeSeconds' in s) dataRow(list,'RPC clock window', (s.blockAgeSeconds == null ? 'Unknown' : s.blockAgeSeconds+'s')+' / −15 to 60s');
}

function setVerdict(state,title,detail) {
  const box = el('verdict');
  box.className = 'verdict ' + state;
  box.querySelector('h3').textContent = title;
  box.querySelector('p').textContent = detail;
}
function resetVerdict() { setVerdict('idle','Awaiting check','Run the model to inspect this order.'); showParameters(); }

el('reference').addEventListener('input', () => { editedNav = true; if (selected) seedModel(); });
el('scenario').addEventListener('change', () => { if (selected) seedModel(); });
el('base-multiplier').addEventListener('input', () => { editedMultiplier = true; if (selected) seedModel(); resetVerdict(); });
el('form').addEventListener('input', resetVerdict);
el('form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    const input = scenarioInput();
    const result = evaluateScenario(input);
    let label = result.reason.replaceAll('_',' ').toLowerCase();
    if (result.reason === 'SOURCE_UNAVAILABLE' && input.sourceIssue) label += ' · ' + input.sourceIssue;
    setVerdict(result.allowed ? 'pass' : 'fail',result.allowed ? 'Intent allowed' : 'Intent blocked',
      selected.symbol + ' · ' + (result.allowed ? usd(result.notionalUsd) + ' notional · '+usd(result.remainingUsd)+' available before intent' : label));
  } catch {
    setVerdict('fail','Check inputs','Use positive decimal quantities and prices within the supported range.');
  }
});
el('symbol').addEventListener('change', event => selectAsset(event.target.value));
el('refresh').addEventListener('click', () => { refreshNetwork(); if (selected) { resetVerdict(); selectAsset(selected.symbol,true); } });
renderClock();
setInterval(renderClock,30000);
refreshNetwork();
showParameters();
try {
  const source = await fetch('./b20_registry.json',{signal:AbortSignal.timeout(5000)});
  if (!source.ok) throw new Error('Registry unavailable');
  registry = await source.json();
  registryMarkup();
  await selectAsset(el('symbol').value);
} catch {
  el('asset-detail').textContent = 'The registry could not be loaded. Refresh to try again.';
  el('simulate').disabled = true;
}
