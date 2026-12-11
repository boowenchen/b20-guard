import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { formatUnits } from './core.mjs';

// Public RPC and public constructor input only. The empty "to" below is contract creation.
const rpcUrl = process.env.B20_BASE_RPC || 'https://mainnet.base.org';
const owner = process.env.GUARD_OWNER || '0xD0c3d94deef47749712b7a1409435b4cba57beef';
const registry = '0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD';
const gasOracle = '0x420000000000000000000000000000000000000F';
const ethUsdFeed = '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70';
if (!/^0x[0-9a-f]{40}$/i.test(owner) || BigInt(owner) === 0n) throw Error('Invalid public constructor owner');
const dest = new URL('../evidence/contract/', import.meta.url);
const samples = [];
const json = value => JSON.stringify(value, null, 2) + '\n';
const word = value => BigInt(value).toString(16).padStart(64, '0');
const numberHex = value => '0x' + BigInt(value).toString(16);
const artifact = JSON.parse(await readFile(new URL('../contracts/out/B20AgentGuard.sol/B20AgentGuard.json', import.meta.url)));
const data = artifact.bytecode.object + word(owner) + word(registry);

async function rpc(method, params, optional = false) {
  const request = { jsonrpc: '2.0', id: samples.length + 1, method, params };
  const sample = { request };
  samples.push(sample);
  const response = await fetch(rpcUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    signal: AbortSignal.timeout(35000)
  });
  if (!response.ok) throw Error(method + ' HTTP ' + response.status);
  const result = await response.json();
  sample.response = result;
  if (result.error && !optional) throw Error(method + ' RPC error ' + result.error.code);
  return result.result;
}

function bytesOfInteger(value) {
  const n = BigInt(value);
  if (n === 0n) return Buffer.alloc(0);
  const hex = n.toString(16);
  return Buffer.from(hex.padStart(hex.length + hex.length % 2, '0'), 'hex');
}

function rlp(item) {
  const list = Array.isArray(item);
  const bytes = list ? Buffer.concat(item.map(rlp)) : item;
  if (!list && bytes.length === 1 && bytes[0] < 128) return bytes;
  const offset = list ? 192 : 128;
  if (bytes.length <= 55) return Buffer.concat([Buffer.from([offset + bytes.length]), bytes]);
  const length = bytesOfInteger(bytes.length);
  return Buffer.concat([Buffer.from([offset + 55 + length.length]), length, bytes]);
}

await mkdir(dest, { recursive: true });
const chainId = await rpc('eth_chainId', []);
if (Number(chainId) !== 8453) throw Error('Expected Base mainnet');
const blockTag = process.argv[2] ? numberHex(process.argv[2]) : 'latest';
const block = await rpc('eth_getBlockByNumber', [blockTag, false]);
const pin = block.number;
const call = (to, calldata) => rpc('eth_call', [{ to, data: calldata }, pin]);
const [estimate, nonce, fees, nav, precision] = await Promise.all([
  rpc('eth_estimateGas', [{ from:owner, data }, pin]), rpc('eth_getTransactionCount', [owner, pin]),
  rpc('eth_feeHistory', ['0x1', pin, [50]]), call(ethUsdFeed, '0xfeaf968c'), call(ethUsdFeed, '0x313ce567')
]);
if (BigInt(fees.oldestBlock) !== BigInt(pin) || BigInt(fees.baseFeePerGas[0]) !== BigInt(block.baseFeePerGas)) {
  throw Error('Fee history returned a different block');
}
const gasLimit = BigInt(estimate);
const tip = BigInt(fees.reward[0][0]);
const baseFee = BigInt(block.baseFeePerGas);
const gasPrice = baseFee + tip;
const maxFee = 2n * baseFee + tip;
const unsigned = Buffer.concat([Buffer.of(2), rlp([
  bytesOfInteger(chainId), bytesOfInteger(nonce), bytesOfInteger(tip), bytesOfInteger(maxFee), bytesOfInteger(gasLimit),
  Buffer.alloc(0), Buffer.alloc(0), Buffer.from(data.slice(2),'hex'), []
])]);
const dynamicArgument = word(32) + word(unsigned.length) + unsigned.toString('hex').padEnd(Math.ceil(unsigned.length / 32) * 64, '0');
const l1 = BigInt(await call(gasOracle, '0x49948e0e' + dynamicArgument));
const simulated = await rpc('eth_simulateV1', [{ blockStateCalls: [{ calls: [
  { from:owner, data, gas:numberHex(gasLimit) }
] }], validation:false }, pin], true);
const simulation = simulated?.[0]?.calls?.[0];
if (simulation && BigInt(simulation.status) !== 1n) throw Error('Deployment simulation reverted');
const executionGas = simulation ? BigInt(simulation.gasUsed) : gasLimit;
const operator = BigInt(await call(gasOracle, '0x275aedd2' + word(executionGas)));
const [roundId, usd,, updatedAt, answeredInRound] = nav.slice(2).match(/.{64}/g).map(v => BigInt('0x' + v));
const decimals = Number(BigInt(precision));
if (!roundId || !usd || usd >= (1n << 255n) || answeredInRound < roundId || decimals !== 8 ||
    updatedAt > BigInt(block.timestamp) || BigInt(block.timestamp) - updatedAt > 86400n) throw Error('Invalid ETH/USD round');
const total = gasPrice * executionGas + l1 + operator;
const check = await rpc('eth_getBlockByNumber', [pin,false]);
if (check.hash !== block.hash) throw Error('Fee measurement block reorged');
const summary = {
  chainId:8453, block:Number(BigInt(pin)), blockHash:block.hash, asOf:new Date(Number(BigInt(block.timestamp))*1000).toISOString(),
  constructorOwner:owner, registry, createDataSha256:createHash('sha256').update(Buffer.from(data.slice(2),'hex')).digest('hex'),
  initBytes:(data.length-2)/2, unsignedType2Bytes:unsigned.length, creationGasEstimate:gasLimit.toString(),
  executionGas:executionGas.toString(), measurement:simulation ? 'eth_simulateV1 deployment gasUsed' : 'eth_estimateGas creation estimate',
  priorityFeeSource:'p50 reward in pinned block', baseFeeWei:baseFee.toString(), priorityFeeWei:tip.toString(),
  gasPriceWei:gasPrice.toString(), maxFeePerGasWei:maxFee.toString(), gasLimit:gasLimit.toString(), nonce:Number(BigInt(nonce)),
  executionWei:(executionGas*gasPrice).toString(), l1FeeWei:l1.toString(), l1Method:'getL1Fee(unsigned type-2 RLP)',
  operatorFeeWei:operator.toString(), gasOracle, ethUsd:formatUnits(usd,decimals), ethUsdFeed, ethUsdUpdatedAt:Number(updatedAt),
  estimatedTotalWei:total.toString(), estimatedTotalEth:formatUnits(total,18),
  estimatedTotalUsd:formatUnits((total * usd + 5n * 10n ** 17n) / 10n ** 18n, decimals),
  operation:'Guard deployment only; inputs and fee market pinned; actual inclusion price and gas can vary.', broadcast:false
};
await writeFile(new URL('mainnet-fee-rpc.json',dest),json({rpcHost:new URL(rpcUrl).hostname, samples}));
await writeFile(new URL('mainnet-fee.json',dest),json(summary));
console.log(json(summary));
