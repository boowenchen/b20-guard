# B20 Guard on Cloudflare

One Worker serves the decision desk, usage ledger, agent tools and signed receipts on the same origin. An authenticated Cloudflare deployment account and Node 24 are sufficient. The Worker creates its SQLite Durable Object and receipt signing identity automatically. Its default Base RPC is public.

For an isolated deployment, extract the standalone ZIP and run the command in its README. It contains the compiled Worker, the static site, the offline verification kit and its own Wrangler configuration. [Standalone Worker archive](sidecoo-b20-worker.zip) · [Package hashes and extracted dry-run evidence](../evidence/worker/standalone-package.json)

Run from the delivered project root. The first command builds a local deployment bundle. The second publishes to the operator's authenticated account and prints the real HTTPS origin.

~~~sh
node worker/release.mjs --dry-run
node worker/release.mjs
~~~

The release script installs the locked Worker dependencies when needed and builds the static assets from the signed evidence. The Worker name is `sidecoo-b20-guard`. To develop locally, install the Worker dependencies and run `npm --prefix worker run dev`. The local origin is `http://127.0.0.1:41872`. [Workers static asset binding](https://developers.cloudflare.com/workers/static-assets/binding/) · [Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

## Bankr Console

Open the Bankr account menu, select **Connections**, then **Custom MCPs → Connect**. Enter the deployed HTTPS origin followed by `/mcp`. Choose **HTTP** transport and **None** for authentication. Bankr discovers the tools when it connects. In a private Console chat, ask for the following preflight. [Bankr connection instructions](https://docs.bankr.bot/agent/advanced/#adding-a-server)

> Use b20_preflight to check an exact output of 0.1 NVDAc on Base. Return the block hash, verdict, reason code and receipt URL.

Live tool arguments are `{"symbol":"NVDAc","quantity":"0.1"}`. Base exposes the most recent 256 block hashes. That is about eight minutes at two seconds per block, or 51 seconds at the sampled cadence. Check the head height before submission. A finalized research receipt can already be expired. The receipt verifier is a reference implementation.

## Deterministic Replay

For the reproducible pair, run the order below, then repeat with `policy.baselineMultiplierWad` set to `1000000000000000000`. The first yields ALLOW. The second yields BLOCK with `MULTIPLIER_CHANGED` at the same block. Pinned calls appear as replays in usage.

~~~json
{"symbol":"NVDAc","quantity":"0.1","blockNumber":68209087}
~~~

The shipped MCP capture comes from a fresh official SDK client on local workerd. A public Console run has its own origin, server identity and receipt URL. [Transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## Routes

| Request | Response |
| --- | --- |
| `GET /`, `GET /analytics` | Decision desk and downloadable usage report |
| `POST /mcp` | Stateless Streamable HTTP, JSON responses, `b20_quote` and `b20_preflight` |
| `GET /api/quote?symbol=NVDAc&quantity=0.1` | Current mainnet exact-output quote |
| `POST /api/quote` | Same quote with JSON order and optional pinned block |
| `POST /api/receipt` | JSON containing `receipt`, absolute `receiptUrl` and `classification` |
| `POST /api/integrations/request` | Submit `integrationName`, `clientName` and a public HTTPS `evidenceUrl`. Returns `integrationId`, one-time-displayed bearer `key` and `status: pending`. |
| `POST /api/integrations/approve` | Submit `integrationId` with the owner bearer token to mark a client reviewed. |
| `GET /api/receipt/<receiptId>` | Immutable flat signed document. The ID hashes the complete receipt. Its `requestHash` independently binds the request. |
| `GET /api/key` | `publicKey` for live receipts and `editionPublicKey` for the packaged evidence, both raw base64url Ed25519 |
| `GET /api/analytics` | Season and 72-hour windows, UTC bounds, coverage, formulas, as-of download URLs |
| `GET /api/analytics?format=json` or `csv` | Eligible and excluded rows for independent recomputation |

For JSON POSTs, set `Content-Type: application/json`. Passing a concrete `blockNumber` replays archived mainnet state. Without it, the service reads the current pinned block. Missing upstream state returns an error. The quote reports a market route failure separately.

Public API routes support cross-origin browser requests. The MCP transport accepts the deployed origin, the Bankr browser origin, or a server-side client without an Origin header. Additional browser client origins can be named in the optional comma-separated `B20_ALLOWED_ORIGINS` binding.

## Ledger and attribution

Every issued decision gets a retrievable signed receipt. A read of the homepage, analytics, an existing receipt or a quote leaves the decision ledger unchanged. Each deployment retains one signing identity in private Durable Object storage. Pin the public key from the intended HTTPS origin independently before using the offline verifier. Local test state lives under `worker/.local` or `worker/.wrangler` and must stay outside distribution archives.

Anonymous use is immediate and appears under `unattributed`. Historical orders, operator demos, monitoring and retries have their own exclusion reasons. Visible dashboard calls carry `X-B20-Source: demo`. The optional labels `team`, `monitor` and `replay` also exclude a call. Client-supplied team names have no effect.

Register an integration and pass its key as `Authorization: Bearer <key>` to the live receipt or MCP endpoint. Registration publishes the names and evidence URL in the analytics directory. Pending credentials work immediately. The owner checks the public evidence and approves the request with the `B20_OWNER_TOKEN` secret. Subsequent live calls qualify for external metrics. Pending requests expire after seven days. The ledger stores the credential digest. Existing `B20_INTEGRATIONS` records remain supported as reviewed clients. A team's clients share its public integration ID.

The Worker limits API and MCP requests per IP to 20 per minute per Cloudflare location. It retains up to 250 anonymous, pending or tagged receipt rows in a rolling 24 hours, then returns a capacity error. Their receipt URLs expire with the records unless the same receipt was also issued to a reviewed client. The operator can configure a private archive endpoint as the `B20_BASE_RPC` Worker secret. The default is `https://mainnet.base.org`, with dRPC and PublicNode as ordered backups. [Cloudflare rate limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

A live call from a reviewed client credits one policy and order per UTC date. Repeating it with an equivalent quantity or policy creates an excluded retry. Attach an `Idempotency-Key` for retries across a UTC date boundary. The same key and order return the first signed receipt. Reusing it for another order yields HTTP 409. The ledger separates cross-date returns from distinct order-and-policy combinations.

The rolling and season reports export the same as-of cutoff in UTC. They display the first available observation and null for ratios with empty denominators. They report service-executed volume and verified mainnet attribution as zero. Downstream client trading remains unknown.

## Local acceptance

~~~sh
node worker/release.mjs --dry-run
npm --prefix worker test
node worker/tests/accept.mjs
~~~

Acceptance starts and stops disposable, loopback Wrangler instances. It checks same-block quotes, fresh-client MCP discovery, ALLOW and BLOCK signatures, signer persistence, restart recovery, current mainnet reads and independent JSON/CSV counts. A separate local ledger tests authenticated attribution and concurrent retries. [Original acceptance evidence](../evidence/worker/acceptance.json) · [SDK transcript](../evidence/worker/mcp.json) · [Downloadable test ledger](../evidence/worker/analytics.json)
