import registry from '../data/b20_registry.json' with {type:'json'};
import {abiWords, formatUnits, units} from './core.mjs';

export {registry};
export const BASE = 'https://mainnet.base.org';
export const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const ORACLE = '0x3f3e8cf41cdd3b1d118c16471ab0113dfddd5cad';
export const MULTICALL = '0xca11bde05977b3631167028862be2a173976ca11';
const factories = [
  {address:'0x9cb220581b91b0c83223012fe69688b92ad07a76', quoter:'0x1ddfec5058180c207f55bb77d95acdd0d8227868', kind:'Metaquoter'},
  {address:'0xf8f2eb4940cfe7d13603dddd87f123820fc061ef', quoter:'0x514c8b5f54112481e28028f1166bd78501089259', kind:'QuoterV2'}
];
const zero = '0x' + '0'.repeat(40);
const word = x => BigInt(x).toString(16).padStart(64,'0');
const data = (selector, ...args) => '0x' + selector + args.map(word).join('');
const asAddress = val => '0x' + abiWords(val,1)[0].toString(16).padStart(40,'0');
const call = (to, calldata, tag, isSwap = false) => ['eth_call',[isSwap ?
  {to, data:calldata, from:zero, gas:'0x7a1200', gasPrice:'0x0'} : {to,data:calldata},tag]];
function words(hex) {
  if (typeof hex !== 'string' || (hex.length-2)%64 !== 0) throw Error('Incomplete ABI output');
  return abiWords(hex, (hex.length-2)/64);
}
function symbolText(hex) {
  const b = words(hex);
  if (b[0] !== 32n || b[1] > 16n) throw Error('Malformed token symbol');
  return String.fromCharCode(...hex.slice(130,130+Number(b[1])*2).match(/../g).map(x=>parseInt(x,16)));
}
export function instrument(symbol) {
  const token = registry.tokens.find(t=>t.symbol===symbol && t.status==='verified_mainnet');
  if (!token) throw Error('Unknown B20 symbol');
  return token;
}
export function checkBlockNumber(number) {
  if (!Number.isSafeInteger(number) || number < 1) throw Error('Invalid Base block number');
  return '0x' + number.toString(16);
}
// Each batch is a read-only RPC round. A missing archive state, timeout or rate limit
// interrupts the request, so a provider outage cannot be presented as NO_ROUTE.
export async function batch(calls, options = {}) {
  if (options.transport) return await options.transport(calls);
  const urls = [...new Set([options.rpc || BASE, ...(options.fallbacks || [])])];
  const attempts = urls.length > 1 ? urls.length : 5;
  const outputs = [];
  for (let i=0; i<calls.length; i+=3) {
    const chunk = calls.slice(i,i+3);
    const request = chunk.map(([method,params],j)=>({jsonrpc:'2.0',id:j+1,method,params}));
    let responses;
    for (let attempt=0; attempt<attempts; attempt++) {
      const index = ((options.rpcIndex || 0) + attempt) % urls.length;
      let waitMs=1100*(attempt+1);
      try {
        const res = await fetch(urls[index],{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),
          signal:AbortSignal.timeout(18000)});
        if (!res.ok) {
          if (res.status===429) {
            const retry=Number(res.headers.get('retry-after'));
            waitMs=Math.max(2500*2**attempt,Math.min(30000,Number.isFinite(retry)?retry*1000:0));
          }
          throw Error('RPC HTTP ' + res.status);
        }
        const body = await res.json();
        if (!Array.isArray(body) || body.length !== chunk.length) throw Error('Incomplete JSON-RPC batch');
        responses = request.map(q=>body.find(a=>a.id===q.id));
        if (responses.some(a=>!a || (!Object.hasOwn(a,'result') && !a.error))) throw Error('Unmatched JSON-RPC response');
        if (responses.some(a=>a.error && (a.error.code === -32005 || /rate limit|request limit|too many requests|temporarily unavailable|missing trie node|historical state unavailable/i.test(a.error.message)))) throw Error('RPC provider unavailable');
        options.trace?.({request,response:body});
        if (urls.length > 1) options.rpcIndex = index;
        break;
      } catch (err) {
        if (attempt===attempts-1) throw Error('RPC unavailable: '+err.message);
        if (urls.length === 1) await new Promise(resolve=>setTimeout(resolve,waitMs));
      }
    }
    outputs.push(...responses);
  }
  return outputs;
}
const need = row => {
  if (row?.error || row?.result == null) throw Error('RPC data unavailable: ' + (row?.error?.message || 'empty result'));
  return row.result;
};
async function required(calls, options) { return (await batch(calls,options)).map(need); }
// Multicall3 aggregates only view getters. Quoter simulations run separately with a
// fixed transaction context. aggregate returns the EVM block number as a cross-check.
async function readViews(calls,tag,options) {
  if (!calls.length) return [];
  const tuples=calls.map(([, [{to,data:hex}]])=>{
    const bytes=hex.slice(2);
    return word(to)+word(64)+word(bytes.length/2)+bytes.padEnd(Math.ceil(bytes.length/64)*64,'0');
  });
  let pos=32*tuples.length;
  const offsets=tuples.map(t=>{const start=pos;pos+=t.length/2;return word(start);});
  const calldata='0x252dba42'+word(32)+word(tuples.length)+offsets.join('')+tuples.join('');
  const [raw]=await required([call(MULTICALL,calldata,tag)],options);
  const body=raw.slice(2);
  const at=offset=>BigInt('0x'+body.slice(2*offset,2*offset+64));
  if (at(0)!==BigInt(tag) || at(32)!==64n || at(64)!==BigInt(calls.length)) throw Error('Multicall block or count mismatch');
  return calls.map((_,i)=>{
    const start=96+Number(at(96+i*32));
    const size=Number(at(start)),content=body.slice((start+32)*2,(start+32+size)*2);
    if (content.length!==size*2) throw Error('Incomplete Multicall result');
    return '0x'+content;
  });
}
export async function pin(blockNumber, options = {}) {
  const tag = blockNumber === undefined ? 'finalized' : checkBlockNumber(blockNumber);
  const [chain, block] = await required([['eth_chainId',[]],['eth_getBlockByNumber',[tag,false]]],options);
  if (BigInt(chain)!==8453n || !/^0x[0-9a-f]{64}$/i.test(block.hash) ||
      (blockNumber!==undefined && BigInt(block.number)!==BigInt(blockNumber))) throw Error('Base block identity mismatch');
  return {chainId:8453,blockNumber:Number(BigInt(block.number)),blockHash:block.hash.toLowerCase(),
    blockTimestamp:Number(BigInt(block.timestamp)),tag:block.number};
}
export async function confirmPin(block, options) {
  const [check] = await required([['eth_getBlockByNumber',[block.tag,false]]],options);
  if (check.hash.toLowerCase()!==block.blockHash) throw Error('Block hash changed during read');
}
export async function readMultipliers(token, block, options) {
  const [mul,reg] = await required([call(token.address,'0xa60bf13d',block.tag),
    call(ORACLE,data('d4197e82',token.address),block.tag)],options);
  return decodeMultipliers(mul,reg);
}
function decodeMultipliers(mul, reg) {
  const [oracle,paused] = abiWords(reg,2);
  if (paused>1n) throw Error('Invalid issuer pause flag');
  return {multiplierWad:abiWords(mul,1)[0].toString(),registryMultiplierWad:oracle.toString(),oraclePaused:paused===1n};
}
function revertDetails(error) {
  if (!error || !(/revert/i.test(error.message) || error.code===3)) return null;
  const bytes = typeof error.data === 'string' ? error.data.toLowerCase() : null;
  let message = error.message;
  if (bytes?.startsWith('0x08c379a0') && bytes.length>=138) {
    const length = Number(BigInt('0x'+bytes.slice(74,138)));
    const encoded = bytes.slice(138,138+length*2);
    if (encoded) message = new TextDecoder().decode(Uint8Array.from(encoded.match(/../g), x=>parseInt(x,16)));
  }
  return {revertData:bytes,revertReason:message};
}
function signedDecimal(numerator, denominator, decimals) {
  const negative = numerator<0n;
  const scaled = ((negative?-numerator:numerator)*10n**BigInt(decimals)+denominator/2n)/denominator;
  return (negative && scaled!==0n ? '-' : '') + formatUnits(scaled,decimals);
}
// Compare the actual fee-inclusive cost with the selected pool's pre-swap marginal price.
// Both inputs are smallest-unit ratios so unlike token decimals cancel exactly.
export function impactFraction(route, amountOutRaw) {
  const sqrtSquared = BigInt(route.sqrtPriceX96Before)**2n, q192=1n<<192n;
  const zeroForOne = route.token0===USDC;
  const midNum = zeroForOne ? q192 : sqrtSquared, midDen = zeroForOne ? sqrtSquared : q192;
  const midpoint = BigInt(amountOutRaw)*midNum;
  return [(BigInt(route.amountInRaw)*midDen-midpoint)*10000n,midpoint];
}
function unpackSpacings(result) {
  const [offset,count,...spacings]=words(result);
  if (offset!==32n || BigInt(spacings.length)!==count || count>64n ||
      spacings.some(s=>s<=0n || s>=2n**23n)) throw Error('Invalid factory tick spacings');
  return spacings.map(Number);
}
export async function readQuote(input, options = {}) {
  const token = instrument(input.symbol);
  if (typeof input.quantity!=='string') throw Error('Quantity must be a decimal string');
  const out = units(input.quantity,token.decimals);
  if (!out) throw Error('Quantity must be positive');
  const block = await pin(input.blockNumber,options), tag=block.tag;
  const [sym,dec,mul,reg,round,feedScale,usdcScale,...tiers]=await readViews([
    call(token.address,'0x95d89b41',tag),call(token.address,'0x313ce567',tag),call(token.address,'0xa60bf13d',tag),
    call(ORACLE,data('d4197e82',token.address),tag),call(token.feed.address,'0xfeaf968c',tag),
    call(token.feed.address,'0x313ce567',tag),call(USDC,'0x313ce567',tag),...factories.map(f=>call(f.address,'0x9cbbbe86',tag))
  ],tag,options);
  const [roundId,answer,,updatedAt,answeredInRound]=abiWords(round,5);
  if (symbolText(sym)!==token.symbol || BigInt(dec)!==BigInt(token.decimals) || BigInt(usdcScale)!==6n ||
      BigInt(feedScale)!==8n || !roundId || !answer || answer>=1n<<255n || !updatedAt || updatedAt>BigInt(block.blockTimestamp) ||
      answeredInRound<roundId) throw Error('Token or NAV provenance mismatch');
  const candidates=factories.flatMap((f,i)=>unpackSpacings(tiers[i]).map(tickSpacing=>({...f,tickSpacing})));
  const addresses=await readViews(candidates.map(f=>call(f.address,data('28af8d0b',USDC,token.address,f.tickSpacing),tag)),tag,options);
  const pools=candidates.map((f,i)=>({...f,pool:asAddress(addresses[i])})).filter(f=>f.pool!==zero);
  const selectors=['0x0dfe1681','0xd21220a7','0xc45a0155','0xd0c93a7c','0x1a686502','0x3850c7bd'];
  const states=await readViews(pools.flatMap(p=>selectors.map(sel=>call(p.pool,sel,tag))),tag,options);
  const swaps=await batch(pools.map(p=>call(p.quoter,p.kind==='Metaquoter'?
    data('6d8545c9',p.pool,USDC,out,0):data('fa6af908',USDC,token.address,out,p.tickSpacing,0),tag,true)),options);
  const routes=pools.map((p,i)=>{
    const [a,b,parent,spacing,liq,slot]=states.slice(i*selectors.length,(i+1)*selectors.length);
    const token0=asAddress(a),token1=asAddress(b), sqrtBefore=words(slot)[0];
    if (![token0,token1].includes(USDC) || ![token0,token1].includes(token.address.toLowerCase()) ||
        asAddress(parent)!==p.address || BigInt(spacing)!==BigInt(p.tickSpacing)) throw Error('Pool provenance mismatch');
    const route={pool:p.pool,factory:p.address,quoter:p.quoter,quoterKind:p.kind,tickSpacing:p.tickSpacing,
      token0,token1,liquidity:BigInt(liq).toString(),sqrtPriceX96Before:sqrtBefore.toString()};
    const reply=swaps[i];
    if (reply.error) {
      const reason=revertDetails(reply.error);
      if (!reason) need(reply);
      return {...route,status:'REVERT',...reason};
    }
    const [amount,sqrtAfter,ticks]=abiWords(need(reply),p.kind==='Metaquoter'?3:4);
    if (!amount || !sqrtAfter || !sqrtBefore) throw Error('Quoter returned incomplete output');
    return {...route,status:'QUOTED',amountInRaw:amount.toString(),sqrtPriceX96After:sqrtAfter.toString(),
      initializedTicksCrossed:Number(ticks),rawReturn:reply.result};
  });
  await confirmPin(block,options);
  const active=routes.filter(r=>BigInt(r.liquidity)>0n).length;
  const best=routes.filter(r=>r.status==='QUOTED').reduce((a,b)=>!a || BigInt(b.amountInRaw)<BigInt(a.amountInRaw)?b:a,null);
  const base={chainId:8453,blockNumber:block.blockNumber,blockHash:block.blockHash,blockTimestamp:block.blockTimestamp,
    symbol:token.symbol,asset:token.address.toLowerCase(),quantity:formatUnits(out,token.decimals),amountOutRaw:out.toString(),
    assetDecimals:token.decimals,side:'BUY_EXACT_B20_OUT',settlementAsset:USDC,settlementDecimals:6,
    ...decodeMultipliers(mul,reg),feed:token.feed.address.toLowerCase(),navUsd:formatUnits(answer,8),navRaw:answer.toString(),
    roundId:roundId.toString(),navUpdatedAt:Number(updatedAt),poolCount:routes.length,activePools:active,routes};
  if (!best) return {...base,status:'NO_ROUTE',pool:null,liquidity:null,amountInUsdc:null,priceImpactBps:null,
    reason:routes.length?'All discovered direct-pool simulations reverted':'No USDC pool at any enabled tick spacing'};
  const [impactN,impactD]=impactFraction(best,out);
  const pre=BigInt(best.sqrtPriceX96Before)**2n,post=BigInt(best.sqrtPriceX96After)**2n;
  const cost=BigInt(best.amountInRaw);
  // Raw USDC is E6, B20 is E8 and NAV is E8. Calculate in integer arithmetic throughout.
  const costE=cost*10n**BigInt(token.decimals+2);
  return {...base,status:'QUOTED',pool:best.pool,liquidity:best.liquidity,quoter:best.quoter,
    amountInRaw:best.amountInRaw,amountInUsdc:formatUnits(cost,6),priceImpactBps:signedDecimal(impactN,impactD,6),
    midPriceMoveBps:signedDecimal((best.token0===USDC?pre-post:post-pre)*10000n,best.token0===USDC?post:pre,6),
    executionUsdPerToken:signedDecimal(cost*10n**BigInt(token.decimals),out*1000000n,8),
    navDeviationBps:signedDecimal((costE-out*answer)*10000n,out*answer,6)};
}
