# pegproof

pegproof tracks the on-chain supply of Robinhood's tokenized stocks on Robinhood Chain
(chain ID 4663) and publishes it at [pegproof.com](https://pegproof.com).

Its home page compares five issuers of tokenized stocks (Robinhood, Coinbase, Ondo, xStocks and
bStocks): one stock across issuers, and five checks for every token and every issuer (Supply,
Minters, Multiplier, Token list, Issuer actions). Each check is green when it adds up, red with its
transactions, blue for an open question pegproof cannot explain yet, or grey until it is checked.
Robinhood's tokens are checked in full; the other issuers' checks come one at a time, with the
facts read from their contracts and published lists shown in the meantime.

## What it does

- **Reads the chain directly.** For every tracked token it ingests the contract's event logs and
  takes periodic snapshots of `totalSupply`, the multiplier and related values with `eth_call`.
  Every published figure comes from the chain; the only off-chain input is Robinhood's official
  token list, used to decide which contracts are Robinhood's.
- **Checks supply against an event ledger.** Every mint and burn is kept in a ledger. About once
  an hour each token's full history is summed and compared with the snapshotted supply at a stated
  block: it either reconciles exactly, does not reconcile (the difference is published), or is
  waiting for the ledger to catch up.
- **Raises flags.** Detectors look for ledger/chain divergence, unusually large issuance or
  redemption, mints or burns outside the known addresses, unexpected treasury outflows, multiplier
  decreases and new treasury candidates. Open flags, data freshness and ledger coverage are shown
  as three separate facts rather than one health badge.
- **Keeps a registry matched to Robinhood's official list.** The token list is compared once a day
  with Robinhood's official Stock Token list, and any difference raises an alert. New official
  addresses are onboarded with one reviewed command after on-chain checks. Look-alike contracts
  using the same ticker or name are linked to the real token.

What it does not do: verify off-chain backing, give financial advice, or assert wrongdoing. See
[METHODOLOGY.md](METHODOLOGY.md) for the exact rules, thresholds and limits.

## Verify it yourself

Every token page lists the exact `eth_call`s behind its figures, for a block explorer, a wallet
console, Foundry `cast` or `curl`. Each token also has a check script:

```sh
curl -fsSL https://pegproof.com/t/<TICKER>/verify.sh | sh
```

It is plain POSIX `sh` that needs only `curl` and `bc`. It re-reads the token's supply,
multiplier, price and paused flag at the block pegproof read them and prints `MATCH`, `DIFFERS` or
`NOT CHECKED` for each value. It only reads; nothing is signed or sent. Exit codes:

| code | meaning |
|---|---|
| 0 | every value matches |
| 1 | at least one value differs |
| 2 | something could not be checked (no answer, wrong chain, or a missing tool) |

To ask a different Robinhood Chain node, set `PEGPROOF_RPC=https://your-node` before `sh`. Reading
the script before running it is encouraged.

## API

Everything is free, with no account and no API key: the pages, CSV exports, `verify.sh` scripts,
`/registry.json`, `/registry.csv`, the citable daily series under `/v1/series`, the address lookup
`/v1/address/{address}` (registry token, known look-alike or neither), the structured JSON routes
under `/api/v1/*` and the MCP server at `/mcp`. One limit applies to every route: 100 requests a
minute per client. Routes and the response envelope are documented at
[pegproof.com/docs](https://pegproof.com/docs). The x402 payment code is kept in `api/` behind the
`PAYMENTS` switch, which is off.

## Architecture

- **api worker** (`api/`): a Cloudflare Worker built on Hono. It renders the HTML pages, serves
  the CSV and JSON routes, `verify.sh` and the MCP server. It only reads the database.
- **collector worker** (`collector/`): a Cloudflare Worker on a cron trigger every 10 minutes. Each
  tick ingests and classifies new events, takes balance snapshots, runs the reconciliation and the
  detectors, materializes what the pages read, and sends alerts.
- **D1**: both workers share one Cloudflare D1 (SQLite) database. The schema is in
  `collector/schema.sql`.
- **Ingest relay**: the public Robinhood Chain RPC rate-limits Cloudflare's shared egress IPs, so
  `eth_getLogs` can be fetched by a small relay client (`collector/scripts/ingest-relay.mjs`) running
  on a GitHub Actions runner. The relay only forwards RPC responses to guarded collector routes;
  cursors, classification and database writes stay in the worker. The collector can trigger the
  relay workflow on each tick; without a dispatch token it fetches logs itself.
- **Pinned state reads** (`eth_call` at a fixed block) go through an archive-capable RPC
  (Alchemy), because the public RPC serves historical state only a few thousand blocks back.

## Repository layout

| path | contents |
|---|---|
| `api/` | public worker: routes, page rendering, MCP server, static files and fonts; the x402 gate, off |
| `collector/` | ingest worker: chain reads, ingest, snapshots, detectors, alerts; operational scripts |
| `registry/` | token registry: data, sources, JSON schema, build and validation code |
| `scripts/` | root tooling: `registry:sync` and `export:source` |
| `test/` | root tests covering the registry, scripts and cross-package checks |

`METHODOLOGY.md` is the source for the methodology page; the api package renders it.

## Running locally

Node.js and npm are required. Install each package separately:

```sh
npm ci && (cd api && npm ci) && (cd collector && npm ci)
(cd api && npm run types) && (cd collector && npm run types)   # generates worker-configuration.d.ts
```

Tests and type checks:

```sh
npx vitest run && npx tsc --noEmit                 # root: registry, scripts, test/
(cd api && npm test && npx tsc --noEmit)
(cd collector && npm test && npx tsc --noEmit)
```

The collector and api tests run inside the Workers runtime with a local D1, so they need no
account and make no network calls.

The hygiene tests (and `npm run export:source`) read strings that must never appear in published
output from `.hygiene-needles` at the repository root, one per line (`#` starts a comment). The
file is git-ignored, and the identity sweep runs only where that file exists: without it the
hygiene tests skip their identity checks (reported as skipped) and run everything else, while
`npm run export:source` refuses to run. To enable the sweep, create it, for example with your own
name and e-mail address.

To run the workers with `wrangler dev` you need your own Cloudflare account and a D1 database.
In both `api/wrangler.jsonc` and `collector/wrangler.jsonc`, replace `<your-cloudflare-account-id>`
with your account id and `<your-d1-database-id>` with the id of your D1 database (from
`wrangler d1 create pegproof` or the dashboard), then apply the schema locally with
`cd collector && npm run migrate:local`. `npm run dev` in `collector/` enables manual cron
triggers. Secrets are set with `wrangler secret put` (or `.dev.vars` locally):

- collector: `ALCHEMY_KEY` (required, since `ANCHOR_MODE` is `alchemy-finalized`), and optionally
  `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` (alerts), `DEBUG_TRIGGER_TOKEN` (guarded manual tick
  and relay routes), `GH_DISPATCH_TOKEN` (relay workflow dispatch). The workflow it dispatches is
  the plain var `RELAY_WORKFLOW` in `collector/wrangler.jsonc`, written `owner/repo/workflow.yml`;
  point it at your own workflow or remove it. Unset or malformed, the collector never calls
  GitHub and fetches logs itself.
- api: `PUBLIC_ENABLED=1` to serve the site (anything else answers 503). `PAYMENTS` is `0`
  (everything free); `1` turns the x402 gate back on and then needs `PAY_TO_ADDRESS`,
  `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET`.

To refresh the registry from Robinhood's official list, run `npm run registry:sync` (add
`-- --dry-run` to only print the diff), review the changes and run the tests.

## Related repositories

- [xplowdie/rwa-registry](https://github.com/xplowdie/rwa-registry): the token registry on its own, its
  data (CC-BY-4.0) and the code that builds and validates it (MIT), for anyone who only needs the list.
- [xplowdie/b20-verify](https://github.com/xplowdie/b20-verify): a small command that rebuilds the
  checks of Coinbase's B20 tokens on Base from public data (MIT).

## Licenses

- Code: [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
- Registry data (`registry/data/`, `registry/sources/`): CC-BY-4.0.
