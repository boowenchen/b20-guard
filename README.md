# sidecoo B20 Guard

A pre-trade policy check for agents researching Coinbase tokenized equities (B20) on Base. Enter an exact quantity, get the exact Aerodrome Slipstream USDC cost at a pinned Base block, and receive an Ed25519-signed ALLOW or BLOCK receipt verifiable offline and against any independent archive RPC.

- **Live Decision Desk:** https://b20.sidecoo.com
- **Live MCP Endpoint (Streamable HTTP, no auth):** `https://b20.sidecoo.com/mcp` ([live SDK capture](evidence/public/mcp-live.json))
- **Live Usage Analytics & CSV/JSON Exports:** https://b20.sidecoo.com/analytics · https://b20.sidecoo.com/api/analytics
- **Live Ed25519 Signing Key:** https://b20.sidecoo.com/api/key
- **Base Mainnet Verified Guard (`B20AgentGuard`):** [`0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389`](https://base.blockscout.com/address/0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389?tab=contract) ([Sourcify exact_match](https://repo.sourcify.dev/8453/0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389) · [Basescan](https://basescan.org/address/0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389) · [Mainnet evidence](evidence/contract/mainnet-live.json))
- **Mainnet Recorded Decisions (ERC-8021 Builder Code `sidecoo_b20`):** [ALLOW · 0.1 NVDAc](https://base.blockscout.com/tx/0x2c8c8f009719ee80032127edc3474b60df9e40b39bb64d3362704ec2e739e7db) · [BLOCK · 5.0 NVDAc (`NOTIONAL_LIMIT`)](https://base.blockscout.com/tx/0xf28215b47b340db20ca3e2786dc5a94889bd1aa3eb5519e4573406c532b2a531)
- **Demo Video (62.5s, 1080p captioned):** [b20-guard-demo.mp4](https://github.com/boowenchen/b20-guard/releases/download/v1.0.0/b20-guard-demo.mp4) · [Release v1.0.0](https://github.com/boowenchen/b20-guard/releases/tag/v1.0.0)

![Decision desk](web/evidence/desktop.png)

## Try it live

Open the [live decision desk](https://b20.sidecoo.com/) with no login and no wallet required. Follow the agent's proposal to buy 5 TSLAc (1,791.59 USDC → `BLOCK / NOTIONAL_LIMIT` against the 500 USDC cap), compare it with the approved 0.1 TSLAc revision (35.82 USDC → `ALLOW / PASS`), then replay Coinbase's October 1 NVDAc cash dividend. The Worker also serves live Base quotes, shareable signed receipts and the downloadable [analytics ledger](https://b20.sidecoo.com/analytics).

Quick live check from any terminal:

~~~sh
curl -fsS "https://b20.sidecoo.com/api/quote?symbol=NVDAc&quantity=0.1"
curl -fsS "https://b20.sidecoo.com/api/key"
~~~

## Replay a decision in under a minute

~~~sh
node verify-receipt.mjs evidence/receipts/NVDAc-0.1.json
node verify-receipt.mjs evidence/receipts/dividend-after-old.json --raw evidence/rpc/dividend-after-old-drpc.json
node verify-receipt.mjs evidence/receipts/NVDAc-5.json --rpc https://base.drpc.org
node data/verify-edition.mjs
~~~

The first command uses Node's Ed25519 verifier, the bundled evidence public key and the canonical request hash. Price and policy replay use this project's **reference implementation**. The second command recomputes the receipt from archived RPC responses offline. The third uses another provider at the signed block. The fourth checks all 12 receipts against both providers' transcripts and verifies the dividend transaction and block ancestry. A mismatch exits nonzero. [Portable verifier kit](evidence/replay-kit.zip) · [Edition public key](evidence/apex-public-key.json) · [Provider comparisons](evidence/apex-comparison.json)

For a Worker receipt, download its JSON and save the deployment's public key from `/api/key` through a trusted connection. Pass `--key worker-public-key.json` to the same verifier. At this endpoint, `publicKey` identifies the Worker and `editionPublicKey` identifies the packaged evidence signer. The Node MCP server generates a fresh in-memory key per process and exposes it via `b20_signing_key`. The Worker persists its key across restarts.

## What the price means

At Base block **68,209,087** on **2026-12-09 at 16:03:13 UTC**, both Base's public RPC and dRPC returned identical original call results. The quantities below are raw B20 tokens in human units. Each cost is the USDC needed to receive exactly that quantity. Price impact compares the fee-inclusive execution price with the selected pool's pre-swap midpoint.

| Asset | Active / discovered direct pools | 0.1 token, USDC | 5 tokens, USDC |
| --- | ---: | ---: | ---: |
| NVDAc · NVIDIA | 2 / 6 | 13.326703 | 666.348787 |
| TSLAc · Tesla | 2 / 2 | 35.824975 | 1,791.587226 |
| AMDc · AMD | 3 / 3 | 43.615658 | 2,181.329483 |
| ANTc · Anthropic | 1 / 1 | 11.974226 | 598.751368 |

At the requested block, the engine verifies the symbol, decimals, issuer registry, multiplier and NAV round. It enumerates enabled tick spacings on two Slipstream factories, queries their direct USDC pools, checks pool identity and state, and calls the deployed Metaquoter or QuoterV2 for **every** candidate. It selects the lowest successful input cost. Each receipt carries the selected pool, Quoter, amount in base units, exact output, active liquidity, ticks crossed, pre/post square-root prices, original Quoter return bytes and any candidate reverts. Pool state getters use Multicall3 with a returned block-number check. The engine rechecks the header hash at the end. [Benchmark rows](evidence/apex-benchmark.json) · [Aero Base deployments](https://github.com/dromos-labs/metadex-slipstream-public/blob/main/deployment-addresses/cl-base.json) · [Aerodrome Gauges V3 deployments](https://github.com/aerodrome-finance/slipstream/blob/main/README.md#gauges-v3-deployment)

Each quote models a direct, single-pool purchase at the pinned state, from the zero address with zero gas price in `eth_call`. Fees or discounts tied to the executing sender, priority fees, multihop routing and subsequent state changes can affect a wallet's actual cost. The receipt exposes both fee-inclusive price impact and the post-swap midpoint change. A fully enumerated search with no successful quote returns `NO_ROUTE` and its reasons. An RPC/archive failure is a tool error.

The default research policy recognizes a fixed per-asset multiplier, requires an open New York core session and an in-session NAV at most 3,600 seconds old, and limits price impact to 100 bp, absolute NAV deviation to 200 bp and each order to 500 USDC. It treats USDC as USD for the NAV comparison. The four small orders passed and the four large orders exceeded the budget. The guard's five-argument `registerPolicy` sets the per-order cap in USD E8 and the impact cap in basis points. At the benchmark block, the signed 5 NVDAc quote also returns `NOTIONAL_LIMIT` on the guard. The owner can set multiple trading sessions in one `setSessions` call. [Policy implementation](mcp-server/apex.mjs) · [Contract replay](evidence/contract/fork-verified.json) · [Issuer evidence](evidence/sources/coinbase-list.json)

## NVDAc cash dividend

Coinbase's October 1 cash dividend changed the effective multiplier from `1000000000000000000` to `1000537939576369481` WAD. The transaction is in block **52,041,960**. The preceding block is its parent. The change is **+5.37939576369481 bp**. The historical experiment fixes quantity at one token, reference price and quote at 100 USD, session open and feed age zero. Only the multiplier and its policy acknowledgement vary. These are controlled historical decisions, reconstructed during the season.

| Probe | Observed multiplier | Acknowledgement | Result |
| --- | --- | --- | --- |
| Before the event | Old | Old | ALLOW · PASS |
| After the event | New | Old | BLOCK · MULTIPLIER_CHANGED |
| Same event block | New | New | ALLOW · PASS |
| Season benchmark | State at block 68,209,087 | Approved new baseline | ALLOW · 133.267526 USDC for 1 NVDAc |

The current comparison reads a real USDC quote, NAV and session. B20 NAV already incorporates the share multiplier. [Signed replay](evidence/apex-replay.json) · [Issuer notice](https://api.coinbase.com/v1/tokenized-stocks/corporate-actions/0d25ab63-6a9b-4f46-93fd-9d7f6fae92da) · [Base dividend transaction](https://base.blockscout.com/tx/0x7aef5d1292d0f78b1cdc05518301553fc7220e5a0022d98b822dc09ac925ddcd)

## Connect an agent

The Worker provides `POST /mcp` with Streamable HTTP, `GET|POST /api/quote`, `POST /api/receipt`, `GET /api/receipt/<id>`, `GET /api/key` and `GET /api/analytics`. Quotes are open to anonymous clients. For a live check, submit the following to `b20_preflight` or `/api/receipt`.

~~~json
{"symbol":"NVDAc","quantity":"0.1"}
~~~

The preflight response contains `receipt`, `receiptUrl` and `classification`. In Bankr Console, select **Connections → Custom MCPs → Connect**, enter `https://b20.sidecoo.com/mcp`, choose **HTTP** and **None** for anonymous access. Ask for the verdict, reason code and receipt URL. Live research checks read the finalized block. Results depend on the market session and block. [Bankr instructions](https://docs.bankr.bot/docs/agent/advanced) · [Public SDK capture](evidence/public/mcp-live.json) · [Local SDK exchange](evidence/worker/mcp.json)

**Before onchain recording, check the block height.** At inclusion the source must be 1–256 blocks behind the recording block. That gives about 8 minutes at 2 seconds per block. In a Base sample ending at block 68,229,986, 256 blocks took **51 seconds** and the finalized head was already 5,574 blocks behind. For recording, request a quote at a recent mined block, verify its hash and obtain the operator's contract signature against that quote. [Two-provider block timestamps](evidence/contract/blockhash-window.json)

## Integrate in 2 minutes

Run these commands in a POSIX shell with curl and Node 24. The default origin is the live Worker (`https://b20.sidecoo.com`). Replace the example names and evidence URL with your public project details. They appear in the integration directory.

~~~sh
ORIGIN=${B20_ORIGIN:-https://b20.sidecoo.com}
KEY=$(curl -fsS "$ORIGIN/api/integrations/request" \
  -H 'Content-Type: application/json' \
  -d '{"integrationName":"example-research","clientName":"research-desk","evidenceUrl":"https://example.org/research"}' | \
  node -p "JSON.parse(require('node:fs').readFileSync(0, 'utf8')).key") &&
curl -fsS "$ORIGIN/api/receipt" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"symbol":"NVDAc","quantity":"0.1"}'
~~~

Keep the returned credential private. A pending key works immediately. The owner reviews the evidence before subsequent live calls can count toward reviewed usage. Check the pending and reviewed lists at https://b20.sidecoo.com/analytics.

## Deterministic Replay

Send this body to the same preflight endpoint to replay Base block 68,209,087.

~~~json
{"symbol":"NVDAc","quantity":"0.1","blockNumber":68209087}
~~~

At that block, 0.1 NVDAc costs 13.326703 USDC and returns `ALLOW / PASS`. Changing the quantity to `5` costs 666.348787 USDC and returns `BLOCK / NOTIONAL_LIMIT`. Fixed-block calls appear as replays in the ledger.

The standalone MCP server also preserves the four original tools for issuer inspection, market hours, hypothetical orders and deployed-guard checks. Run `npm --prefix mcp-server ci`, `npm --prefix mcp-server run build` and `node mcp-server/client.mjs list`. A stdio host can launch `node /absolute/path/to/mcp-server/build/server.js`. The standalone HTTP server starts with `node mcp-server/build/server.js --http --port 3847`. Its local receipt URLs retain the most recent 256 unique requests for the process lifetime. [Both client transcripts](evidence/apex-mcp-transports.json)

## Contract recording and attribution

`B20AgentGuard.recordDecision` accepts an authorized operator's EIP-712 signature and recomputes the verdict from the agent's actual onchain policy. The agent submits the decision. The signature binds chain and guard, customer, token, size, price, source block hash, policy hash, nonce, deadline, receipt hash, request hash, expected result and Builder Codes hash. The hash of the complete signed offchain receipt is SHA-256 of its sorted-key UTF-8 JSON. The contract verifies the operator signature. An independent verifier checks the linked Ed25519 document. A matching refusal emits a successful `DecisionRecorded` event, consumes the nonce, and books zero spend. The original reverting `validateAndRecordIntent` path remains callable. [Contract](contracts/src/B20AgentGuard.sol) · [Independent Anvil event checks](evidence/contract/local-verified.json)

Real ERC-8021 schema-0 attribution bytes are appended to the transaction calldata. On Base mainnet (chain 8453), `B20AgentGuard` is deployed and verified at [`0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389`](https://base.blockscout.com/address/0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389?tab=contract) ([Sourcify exact_match](https://repo.sourcify.dev/8453/0xf8e1c6f67F9F6778D34ff6cdA7896a51752a6389) · [Deploy tx](https://base.blockscout.com/tx/0xe7ec13864357db61dbbfbbfa579a3c102d191de03f1eb97a0d379209cfe38a72)). Two operator-submitted mainnet decisions with ERC-8021 Builder Code `sidecoo_b20` are recorded:
- **ALLOW · 0.1 NVDAc (`PASS`, $13.65334073 booked):** [`0x2c8c8f009719ee80032127edc3474b60df9e40b39bb64d3362704ec2e739e7db`](https://base.blockscout.com/tx/0x2c8c8f009719ee80032127edc3474b60df9e40b39bb64d3362704ec2e739e7db) (block 68,352,790)
- **BLOCK · 5.0 NVDAc (`NOTIONAL_LIMIT`, $0 booked):** [`0xf28215b47b340db20ca3e2786dc5a94889bd1aa3eb5519e4573406c532b2a531`](https://base.blockscout.com/tx/0xf28215b47b340db20ca3e2786dc5a94889bd1aa3eb5519e4573406c532b2a531) (block 68,352,835)

A signed decision must refer to a recent block whose hash the EVM can still verify. The evidence labels the operator, customer, execution state and total mainnet gas spend (`0.000020300829 ETH` across deployment, setup and both recorded decisions). Public Base reads incur no gas spend. [Mainnet live evidence](evidence/contract/mainnet-live.json) · [ERC-8021 specification](https://eips.ethereum.org/EIPS/eip-8021) · [Pinned deployment fee components](evidence/contract/mainnet-fee.json)

## Run locally

With Node 24 or later, run the static decision desk or the full Worker locally:

~~~sh
node web/build.mjs
python -m http.server 41762 --bind 127.0.0.1 --directory web/dist
~~~

To run the full Worker locally, use `node worker/release.mjs --dry-run` followed by `npm --prefix worker run dev` (local origin `http://127.0.0.1:41872`). The standalone Worker ZIP contains the compiled entry, assets and Wrangler configuration. [Standalone Worker ZIP](worker/sidecoo-b20-worker.zip) · [Worker and Bankr setup](worker/README.md)

## Usage and independent acceptance

The ledger reports the season and rolling 72 hours. Reviewed external integrations, unique clients, returns on different UTC dates, DAU, WAU, allow/block rates and unique decisions are derived from downloadable rows. The static edition ships **12 distinct research receipts** and **0 verified external integrations**. Quoted dollars are research notionals. The service executes zero trades. [Usage methodology and endpoints](worker/README.md) · [Offline verification results](evidence/apex-offline-verification.json)

~~~sh
node data/verify-edition.mjs
node data/verify-dividend-event.mjs
node data/benchmark.mjs --block 68209087 --out .local/reproduction
npm --prefix mcp-server run build
npm --prefix mcp-server test
node mcp-server/tests/apex-transport.mjs
python contracts/script/decision_proof.py accept
node mcp-server/tests/integration.mjs
node worker/release.mjs --dry-run
npm --prefix worker test
node worker/tests/accept.mjs
node web/build.mjs
python web/smoke.py
~~~

Contract acceptance uses Foundry and solc 0.8.28. Browser checks use Python Playwright and Chrome or Chromium. Reproducing the network benchmark generates a fresh evidence key in memory and writes the new edition to the specified directory. Signed receipt bodies and request hashes reproduce across providers. Ed25519 signatures belong to the issuing key. [Screen recording instructions](DEMO-SCRIPT.md)
