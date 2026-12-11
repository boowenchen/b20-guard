# Signed guard decisions

`recordDecision` books a customer-authorized policy result. The operator signs an EIP-712 decision, and the customer wallet submits it. Both an approved and a declined request can produce a successful `DecisionRecorded` event. The contract increments the client's nonce for each recorded decision and charges the daily USD allowance on approval. A signed receipt can be booked once per customer. The existing `validateAndRecordIntent` entry point retains its revert-on-denial behavior.

## Receipt binding

| Value | How to verify |
| --- | --- |
| Source document | Run the repository's `verify-receipt.mjs` with the separately distributed Ed25519 public key. `requestHash` is SHA-256 over canonical UTF-8 JSON of the request. `receiptHash` covers the entire signed document including its signature. |
| Operator | Recover the EIP-712 signer from the typed message or event digest. Match it against the event signer and the guard's configured decision signer at inclusion. The owner sets the signer. |
| Domain | Name `sidecoo B20 Guard`, version `3`, recording chain ID, guard address. `DECISION_TYPEHASH` in the ABI lists the sixteen static message fields. |
| Re-evaluation | The guard checks the client's current policy hash, token, quantity, E8 quote price, approved multiplier, expected reason, deadline and nonce. It verifies the recent canonical source header via `blockhash`. A different outcome at inclusion requires a fresh decision. |
| Units | Quantity is normalized to E18 raw B20 tokens. The USD quote is per raw B20 in E8. For 8-decimal B20 against 6-decimal USDC, use `ceil(raw USDC × 10^10 / raw B20)`. Booking uses `ceil(quantity × max(quote, NAV) / 10^18)`. |
| Attribution | For Base schema 0, append the raw ASCII code list, its single-byte length, schema byte `00`, then the sixteen-byte `8021` marker to the ABI calldata. The signed field contains `keccak256(code bytes)`. A zero hash selects bare ABI calldata. Wallets can generate the suffix with `Attribution.toDataSuffix`. |

The EVM verifies the operator's EIP-712 statement and evaluates the Guard policy. The Ed25519 signature and its market evidence are independently verifiable offchain. The reference block must still be accessible to the EVM's 256-block `blockhash` window. Source authority and runtime identity are distinct fields in the exported evidence. [Base Builder Codes](https://docs.base.org/specifications/builder-codes/overview) · [Ox schema-0 encoder](https://github.com/wevm/ox/blob/main/src/erc8021/Attribution.ts)

## Reproduce

For a new onchain record, check the source block against the current head and allow time for inclusion. In the Base sample ending at block 68,229,986 the previous 256 blocks spanned 51 seconds. The finalized research block was already 5,574 blocks behind the head. A recent source block and a matching operator signature are required for this path. [Timestamp evidence](../evidence/contract/blockhash-window.json)

Run `python contracts/script/decision_proof.py accept` from the project root with Python 3.11+, Node, Foundry, solc 0.8.28 and the local IANA timezone database. It saves each command, exit code and output to `evidence/contract/acceptance.json`. The signed market receipts, public key and raw RPC transcripts ship in `evidence/`. The individual commands are also available.

```sh
python contracts/script/decision_proof.py build
python contracts/script/decision_proof.py local
python contracts/script/decision_proof.py fork
python contracts/script/decision_proof.py verify
python contracts/script/decision_proof.py replay-native
node mcp-server/estimate-fee.mjs 68215748
python contracts/script/decision_proof.py deployment
```

The local fixture produces one successful approval and one successful multiplier refusal. Its raw transactions, mined receipts, block headers, typed data, signatures and recorded budgets are saved in `evidence/contract/local-{allow,block}.json`. Each run generates new disposable local accounts. The saved signatures and calldata remain independently verifiable offline.

The NVDAc replay anchors the two shipped 0.1- and 5-token Ed25519 receipts. It uses the issuer oracle registry and Chainlink feed on an Anvil fork. Base implements native B20 instruments with an onchain code marker of `0xef`. The loopback Anvil run replays the separately read `uiMultiplier()` and `multiplier()` values at the token address. The native Base `eth_simulateV1` run executes the same signed calldata with the original token, registry and feed, and verifies the two resulting event topics and payloads byte for byte. The simulation funds only the balances of disposable senders through call-local overrides. The full native RPC request and response are in `evidence/contract/native-base-simulation-rpc.json`.

For this pair the MCP single-order USDC cap yields `PASS` and `NOTIONAL_LIMIT`. The Guard returns the same reasons. The operator signs the exact USDC cost (scaled to E8) and the ceiling of the adverse price impact, computed from the raw selected pool quote. Values at or below zero map to zero, and impact above 10,000 bp may be encoded as 10,001. The Guard checks impact, exact-cost NAV deviation and single-order cost in receipt order before checking the remaining daily budget. The five-argument `registerPolicy` enables these rules and requires a signed quote to book an order. The three-argument setter updates the daily budget and declaration expiry while preserving existing quote limits. Both receipt documents record a decision about a proposed order. Trade count and public Guard transaction count are zero. The suffix `bc_local_w2` is a test value. A production operator supplies the project code assigned in Base Dashboard.

## Deployment cost

`DeployMainnetGuard.s.sol` targets chain 8453 with the Coinbase registry address. `GUARD_OWNER` is a public address. The rehearsal runs Forge's full simulation against a local fork with a funded example sender. Its unsigned creation input is compared to the bytecode and constructor arguments priced by the public Base node. The fee script separately pins L2 base fee, median priority fee, deployment gas, the unsigned type-2 transaction's `getL1Fee(bytes)`, operator fee, ETH/USD and the block hash. The estimate covers one deployment. The precise components and the unrounded wei total are in `evidence/contract/mainnet-fee.json`. [Base fee specification](https://docs.base.org/specifications/transactions/network-fees) · [GasPriceOracle implementation](https://github.com/ethereum-optimism/optimism/blob/develop/packages/contracts-bedrock/src/L2/GasPriceOracle.sol)

## Exchange calendar

`setSessions(opens, closes)` replaces the complete dated calendar in one owner transaction. Supply sorted, nonoverlapping Unix timestamp pairs, omitting holidays and using the actual close on short days. The opening instant is inclusive and the closing instant exclusive. The current session is located by binary search. Calendar changes invalidate outstanding policy signatures. `setSession(open, close)` replaces the calendar with one session.
