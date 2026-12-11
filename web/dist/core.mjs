// Browser and MCP share these units: raw B20 token quantity in E18 and USD per raw token in E8.
export const BASE_RPC = 'https://mainnet.base.org';
const ORACLE_REGISTRY = '0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD';
export const reasons = ['PASS','CIRCUIT_OPEN','POLICY_MISSING','ATTESTATION_REQUIRED','TOKEN_NOT_ALLOWED',
  'INVALID_ORDER','SOURCE_UNAVAILABLE','MULTIPLIER_CHANGED','MARKET_CLOSED','STALE_FEED','SPREAD_EXCEEDED','DAILY_LIMIT',
  'NOTIONAL_LIMIT','PRICE_IMPACT','SIGNED_QUOTE_REQUIRED','NAV_DEVIATION'];
const WAD = 10n ** 18n;
const max128 = (1n << 128n) - 1n;
export function units(value, decimals, max = max128) {
  const raw = String(value);
  if (raw.length > 80 || !/^\d+(\.\d+)?$/.test(raw)) throw Error('Use an unsigned decimal amount.');
  const [whole, fraction = ''] = raw.split('.');
  if (fraction.length > decimals) throw Error('Too many decimal places.');
  const amount = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (amount > max) throw Error('Amount exceeds supported range.');
  return amount;
}
export function formatUnits(value, decimals) {
  const s = BigInt(value).toString().padStart(decimals + 1,'0');
  if (!decimals) return s;
  const fraction = s.slice(-decimals).replace(/0+$/, '');
  return s.slice(0,-decimals) + (fraction ? '.' + fraction : '');
}
export function evaluateScenario(s) {
  for (const flag of ['marketOpen','attested','allowed','breaker','sourceAvailable','feedInSession','hasPolicy']) {
    if ((flag in s || flag === 'marketOpen' || flag === 'attested') && typeof s[flag] !== 'boolean') throw Error('Invalid flag: ' + flag);
  }
  for (const key of ['feedAgeSeconds','maxAgeSeconds','maxSpreadBps']) {
    if (!Number.isSafeInteger(s[key]) || (s[key]<0 && key!=='feedAgeSeconds')) throw Error('Invalid integer: ' + key);
  }
  if (s.maxSpreadBps > 10000) throw Error('Spread exceeds 100 percent.');
  const cap = units(s.cap,8), used = units(s.spent,8);
  const remaining = cap > used ? cap - used : 0n;
  let notional = 0n;
  const result = code => ({code, reason:reasons[code], allowed:code === 0, notionalUsd:formatUnits(notional,8), remainingUsd:formatUnits(remaining,8)});
  if (s.breaker) return result(1);
  if (!cap || s.hasPolicy === false) return result(2);
  if (!s.attested) return result(3);
  if (s.allowed === false) return result(4);
  const quantity = units(s.quantity,18), quote = units(s.quote,8);
  if (!quantity || !quote) return result(5);
  const multiplier = units(s.multiplier,18,(1n<<256n)-1n);
  const snapshot = units(s.snapshot,18,(1n<<256n)-1n);
  const registryMultiplier = s.oracleMultiplier === undefined ? multiplier : units(s.oracleMultiplier,18,(1n<<256n)-1n);
  const reference = units(s.reference,8);
  if (!reference || !multiplier || !registryMultiplier || s.sourceAvailable === false) return result(6);
  if (multiplier !== snapshot || registryMultiplier !== multiplier) return result(7);
  if (!s.marketOpen) return result(8);
  if (s.feedAgeSeconds < 0 || s.feedAgeSeconds > s.maxAgeSeconds || s.feedInSession === false) return result(9);
  const difference = quote > reference ? quote - reference : reference - quote;
  notional = (quantity * (quote > reference ? quote : reference) + WAD - 1n) / WAD;
  if (difference * 10000n > reference * BigInt(s.maxSpreadBps)) return result(10);
  return result(notional > remaining ? 11 : 0);
}
// NYSE published 2026 core calendar. Off-calendar years deliberately fail closed.
const holidays2026 = new Set(['01-01','01-19','02-16','04-03','05-25','06-19','07-03','09-07','11-26','12-25']);
const early2026 = new Set(['11-27','12-24']);
const eastern = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export function marketHours(date = new Date()) {
  const p = Object.fromEntries(eastern.formatToParts(date).map(x=>[x.type,x.value]));
  const md = p.month + '-' + p.day;
  const clock = p.hour + ':' + p.minute;
  const close = early2026.has(md) ? '13:00' : '16:00';
  let reason = 'Core session';
  if (p.year !== '2026') reason = 'Calendar unavailable';
  else if (['Sat','Sun'].includes(p.weekday)) reason = 'Weekend';
  else if (holidays2026.has(md)) reason = 'Exchange holiday';
  else if (clock < '09:30') reason = 'Before core session';
  else if (clock >= close) reason = early2026.has(md) ? 'Early close' : 'After core session';
  const open = reason === 'Core session';
  return {open,status:open ? 'open' : p.year === '2026' ? 'closed' : 'calendar_unavailable',easternDate:p.year+'-'+md,easternTime:clock,reason,scheduledClose:close,timeZone:'America/New_York',calendar:'NYSE core 2026'};
}
export async function rpc(url,method,params) {
  const response = await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(12000)});
  if (!response.ok) throw Error('RPC HTTP ' + response.status);
  const message = await response.json();
  if (message.error || message.result == null) throw Error('RPC did not return ' + method);
  return message.result;
}
export function abiWords(hex, count) {
  if (typeof hex !== 'string' || !/^0x[\da-f]+$/i.test(hex) || hex.length !== 2 + count*64) throw Error('Unexpected ABI result.');
  return hex.slice(2).match(/.{64}/g).map(word=>BigInt('0x'+word));
}
export async function head(url,expectedChain,tag='latest') {
  const [chain, block] = await Promise.all([rpc(url,'eth_chainId',[]),rpc(url,'eth_getBlockByNumber',[tag,false])]);
  if (BigInt(chain) !== BigInt(expectedChain)) throw Error('RPC network does not match the configured chain.');
  return block;
}
export async function inspectToken(registry,symbol,url=BASE_RPC) {
  const t = registry.tokens.find(entry=>entry.symbol === symbol);
  if (!t) throw Error('Unknown registry symbol.');
  if (t.status !== 'verified_mainnet') return {symbol,address:null,status:t.status,source:'registry',reason:'No verified mainnet token'};
  const block = await head(url,8453,'finalized');
  const call = (to,data) => rpc(url,'eth_call',[{to,data},block.number]);
  const [mul,dec,oracle,feed] = await Promise.all([
    call(t.address,'0xa60bf13d'),call(t.address,'0x313ce567'),
    call(ORACLE_REGISTRY,'0xd4197e82'+t.address.slice(2).padStart(64,'0')),
    t.feed ? Promise.all([call(t.feed.address,'0xfeaf968c'),call(t.feed.address,'0x313ce567')]).then(([round,scale])=>{
      const [id,answer,,updated,answered] = abiWords(round,5);
      if (!id || !updated || answered < id || !answer || answer >= 1n<<255n || updated > BigInt(block.timestamp)) throw Error('Invalid oracle round.');
      return {address:t.feed.address,decimals:Number(abiWords(scale,1)[0]),answer:answer.toString(),updatedAt:Number(updated)};
    }).catch(()=>null) : null
  ]);
  const [registryMultiplier,paused] = abiWords(oracle,2);
  if (paused > 1n) throw Error('Unexpected oracle pause flag.');
  return {
    symbol,address:t.address,status:t.status,source:'base_rpc',chainId:8453,
    blockNumber:Number(BigInt(block.number)),blockHash:block.hash,blockTimestamp:Number(BigInt(block.timestamp)),
    decimals:Number(abiWords(dec,1)[0]),multiplierRaw:abiWords(mul,1)[0].toString(),multiplierScale:WAD.toString(),
    registryMultiplierRaw:registryMultiplier.toString(),oraclePaused:paused===1n,
    feed,pools:t.pools,poolEvidenceBlock:registry.block.number
  };
}
export async function checkOnchain({url,chainId,guard,agent,token,quantity,quote,quotedCostUsd,impactBpsCeil}) {
  if (![guard,agent,token].every(x=>/^0x[0-9a-fA-F]{40}$/.test(x) && BigInt(x)!==0n)) throw Error('Supply valid nonzero guard, agent and token addresses.');
  const block = await head(url,chainId);
  const word = x=>BigInt(x).toString(16).padStart(64,'0');
  const hasCost = quotedCostUsd !== undefined;
  if (hasCost !== (impactBpsCeil !== undefined)) throw Error('Supply both exact quote cost and ceiling impact.');
  const args = [agent,token,units(quantity,18),units(quote,8)];
  if (hasCost) {
    if (!Number.isInteger(impactBpsCeil) || impactBpsCeil < 0 || impactBpsCeil > 65535) throw Error('Invalid ceiling impact.');
    args.push(units(quotedCostUsd,8),impactBpsCeil);
  }
  const data = (hasCost ? '0x92c9dc5c' : '0x5450f7ee') + args.map(word).join('');
  const output = await rpc(url,'eth_call',[{to:guard,data},block.number]);
  const [code,value,left] = abiWords(output,3);
  if (!reasons[Number(code)]) throw Error('Unknown guard response.');
  return {mode:'onchain_view',chainId,blockNumber:Number(BigInt(block.number)),blockHash:block.hash,guard,agent,token,code:Number(code),allowed:code===0n,reason:reasons[Number(code)],notionalUsd:formatUnits(value,8),remainingUsd:formatUnits(left,8)};
}

