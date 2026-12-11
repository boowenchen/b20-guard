import {formatUnits, marketHours, units} from './core.mjs';
import {confirmPin, impactFraction, instrument, ORACLE, pin, readMultipliers, readQuote, USDC} from './market.mjs';
import {hashDocument} from './receipt-format.mjs';
export {signReceipt} from './receipt-format.mjs';
export {readQuote};
export const DIVIDEND_TX='0x7aef5d1292d0f78b1cdc05518301553fc7220e5a0022d98b822dc09ac925ddcd';
export const NOTICE='https://api.coinbase.com/v1/tokenized-stocks/corporate-actions/0d25ab63-6a9b-4f46-93fd-9d7f6fae92da';
const ISSUER='https://api.coinbase.com/v1/tokenized-stocks';
const policyVersion='b20-preflight/2';
export function normalizePolicy(symbol, overrides={}) {
  const defaults={baselineMultiplierWad:instrument(symbol).multiplierWad,maxImpactBps:100,maxNavDeviationBps:200,
    maxNotionalUsdc:'500',maxFeedAgeSeconds:3600,requireRegularSession:true};
  if (overrides===null || typeof overrides!=='object' || Array.isArray(overrides) ||
      Object.keys(overrides).some(k=>!Object.hasOwn(defaults,k))) throw Error('Unknown policy input');
  const p={...defaults,...overrides};
  if (typeof p.baselineMultiplierWad!=='string' || !/^[1-9]\d{0,77}$/.test(p.baselineMultiplierWad) ||
      BigInt(p.baselineMultiplierWad)>=(1n<<256n)) throw Error('Invalid acknowledged multiplier');
  if (typeof p.maxNotionalUsdc!=='string' || typeof p.requireRegularSession!=='boolean') throw Error('Invalid policy');
  for (const [name,max] of [['maxImpactBps',10000],['maxNavDeviationBps',10000],['maxFeedAgeSeconds',86400]]) {
    if (!Number.isSafeInteger(p[name]) || p[name]<0 || p[name]>max) throw Error('Invalid policy '+name);
  }
  return {...p,maxNotionalUsdc:formatUnits(units(p.maxNotionalUsdc,6),6)};
}
function multiplierReason(quote,p) {
  if (quote.oraclePaused || BigInt(quote.multiplierWad)===0n || BigInt(quote.registryMultiplierWad)===0n) return 'SOURCE_UNAVAILABLE';
  if (quote.registryMultiplierWad!==quote.multiplierWad || p.baselineMultiplierWad!==quote.multiplierWad) return 'MULTIPLIER_CHANGED';
  return 'PASS';
}
export function decide(quote,p) {
  const m=multiplierReason(quote,p);
  if (m!=='PASS') return m;
  if (quote.status==='NO_ROUTE') return 'NO_ROUTE';
  const blockTime=new Date(quote.blockTimestamp*1000), oracleTime=new Date(quote.navUpdatedAt*1000);
  const session=marketHours(blockTime), feedSession=marketHours(oracleTime);
  if (p.requireRegularSession && !session.open) return 'MARKET_CLOSED';
  if (quote.blockTimestamp-quote.navUpdatedAt>p.maxFeedAgeSeconds || quote.navUpdatedAt>quote.blockTimestamp ||
      (p.requireRegularSession && (!feedSession.open || feedSession.easternDate!==session.easternDate))) return 'STALE_FEED';
  const route=quote.routes.find(r=>r.pool===quote.pool);
  const [n,d]=impactFraction(route,quote.amountOutRaw);
  if (n>d*BigInt(p.maxImpactBps)) return 'PRICE_IMPACT';
  const cost=BigInt(quote.amountInRaw), q=BigInt(quote.amountOutRaw), ref=q*BigInt(quote.navRaw);
  const delta=cost*10n**BigInt(quote.assetDecimals+2)-ref;
  if ((delta<0n?-delta:delta)*10000n>ref*BigInt(p.maxNavDeviationBps)) return 'NAV_DEVIATION';
  if (cost>units(p.maxNotionalUsdc,6)) return 'NOTIONAL_LIMIT';
  return 'PASS';
}
async function receipt(quote,policy,version,mode,reasonCode,inputSources) {
  const {chainId,blockNumber,blockHash,asset,symbol,quantity}=quote;
  const request={schema:'sidecoo.request.v2',mode,chainId,blockNumber,blockHash,symbol,asset,quantity,policyVersion:version,policy};
  return {schema:'sidecoo.receipt.v2',mode,chainId,blockNumber,blockHash,asset,symbol,quantity,quote,policyVersion:version,
    policy,verdict:reasonCode==='PASS'?'ALLOW':'BLOCK',reasonCode,inputSources,request,requestHash:await hashDocument(request),
    execution:'READ_ONLY',tradeExecuted:false};
}
export async function receiptForQuote(quote,policy={}) {
  const p=normalizePolicy(quote.symbol,policy);
  const inputSources={issuer:ISSUER,oracleRegistry:ORACLE,tokenMultiplier:'uiMultiplier()',feed:quote.feed,
    settlement:USDC,quoteMethod:'exact output, direct USDC pools on both enumerated Slipstream factories',
    rpcMethods:['eth_chainId','eth_getBlockByNumber','eth_call'],rpcBlock:quote.blockNumber,
    factories:['0x9cb220581b91b0c83223012fe69688b92ad07a76','0xf8f2eb4940cfe7d13603dddd87f123820fc061ef'],
    selectedPool:quote.pool,selectedQuoter:quote.quoter??null,session:'NYSE core 2026',usdConversion:'1 USDC treated as 1 USD'};
  return receipt(quote,p,policyVersion,'base_preflight',decide(quote,p),inputSources);
}
export async function makeReceipt(input,options={}) {
  const p=normalizePolicy(input.symbol,input.policy);
  return receiptForQuote(await readQuote(input,options),p);
}
// Historical intervention isolates the multiplier. The price, size, session and age stay
// fixed on both sides. Executable current market quotes use the separate preflight above.
export async function historicalReceipt(blockNumber,baselineMultiplierWad,options={}) {
  if (![52041959,52041960].includes(blockNumber)) throw Error('Unrecognized event block');
  if (!['1000000000000000000','1000537939576369481'].includes(baselineMultiplierWad)) throw Error('Unrecognized replay baseline');
  const t=instrument('NVDAc'),block=await pin(blockNumber,options);
  const state=await readMultipliers(t,block,options);
  await confirmPin(block,options);
  const policy={baselineMultiplierWad,scope:'MULTIPLIER_ONLY',controlledSession:'OPEN',controlledFeedAgeSeconds:0,
    controlledReferenceUsd:'100',controlledQuoteUsd:'100'};
  const quote={chainId:8453,blockNumber,blockHash:block.blockHash,blockTimestamp:block.blockTimestamp,symbol:t.symbol,
    asset:t.address.toLowerCase(),quantity:'1',status:'CONTROLLED',amountInUsdc:'100',pool:null,priceImpactBps:null,liquidity:null,...state};
  return receipt(quote,policy,'b20-dividend/1','historical_multiplier_replay',multiplierReason(quote,policy),
    {issuerNotice:NOTICE,transactionHash:DIVIDEND_TX,token:t.address.toLowerCase(),tokenMethod:'uiMultiplier()',
      oracleRegistry:ORACLE,oracleMethod:'getOracleParams(address)',rpcBlock:blockNumber,
      controls:'Fixed experimental price and session. Only the onchain multiplier and acknowledged baseline vary.'});
}
export async function reproduce(request,options={}) {
  if (request.mode==='historical_multiplier_replay')
    return historicalReceipt(request.blockNumber,request.policy.baselineMultiplierWad,options);
  if (request.mode==='base_preflight') return makeReceipt(request,options);
  throw Error('Unsupported receipt mode');
}
