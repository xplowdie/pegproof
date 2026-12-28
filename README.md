# pegproof

pegproof reads tokenized stocks on-chain and publishes what it finds, with the transactions behind each
finding, at [pegproof.com](https://pegproof.com). The findings are in [FINDINGS.md](FINDINGS.md); what is read
and how is in [METHODOLOGY.md](METHODOLOGY.md).

## What it reads

- **Robinhood Chain (Robinhood):** every mint and burn of the Stock Tokens on Robinhood's list, and every
  transfer to or from Robinhood's issuing addresses; the role registry's grants, revokes and upgrades; and each
  token's multiplier, every 10 minutes. About once an hour each token's whole mint and burn history is summed
  and compared with its supply at a stated block.
- **Base (Coinbase B20):** supply against mints and burns, mints against the supply manager's records, the mint
  rate against its allowance, role holders, seizures and pauses, every 10 minutes.
- **Solana (xStocks, Ondo):** each listed Token-2022 mint's powers and who holds them, every 10 minutes; the
  keys that hold them, every minute.
- **Look-alikes:** once a week, contracts on Robinhood Chain that copy a listed token's ticker and name.

When a rule fires, a person looks at it; what holds up becomes a finding. pegproof does not verify off-chain
backing, give financial advice or assert wrongdoing.

## Architecture

Cloudflare Workers, each with its own D1 (SQLite) database:

- **collector** (`collector/`): Robinhood Chain, on a cron every 10 minutes. It ingests and classifies events,
  takes balance snapshots, runs the reconciliation and the detectors, and sends alerts. The public Robinhood
  Chain RPC rate-limits Cloudflare's shared egress IPs, so `eth_getLogs` can be fetched by a small relay
  client (`collector/scripts/ingest-relay.mjs`) on a GitHub Actions runner; cursors, classification and
  database writes stay in the worker. Pinned state reads go through an archive-capable RPC.
- **b20** (`b20/`): Coinbase's B20 tokens on Base.
- **solana** (`solana/`): xStocks' and Ondo's Token-2022 mints on Solana.
- **api** (`api/`): pegproof.com, one page of findings with a status line per check, and the methodology. It
  only reads the databases.

## Repository layout

| path | contents |
|---|---|
| `collector/`, `b20/`, `solana/` | the readers, one Worker each |
| `api/` | the site; `api/scripts/` also copies Ondo's and xStocks' published lists for the Solana reader |
| `registry/` | Robinhood token registry and the look-alike catalogue: data, sources, schema, validation |
| `curated/issuer-lists/` | dated copies of Ondo's and xStocks' published token lists |
| `scripts/` | `registry:sync`, the weekly look-alike scan, and the source exports |
| `test/` | root tests covering the registry, scripts and cross-package checks |

## Running locally

Node.js and npm are required. Install each package separately:

```sh
npm ci && (cd api && npm ci) && (cd collector && npm ci) && (cd b20 && npm ci) && (cd solana && npm ci)
(cd api && npm run types) && (cd collector && npm run types)   # generates worker-configuration.d.ts
```

Tests and type checks:

```sh
npx vitest run && npx tsc --noEmit                 # root: registry, scripts, test/
(cd api && npm test && npx tsc --noEmit)
(cd collector && npm test && npx tsc --noEmit)
(cd b20 && npm test && npx tsc --noEmit)
(cd solana && npm test && npx tsc --noEmit)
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
- api: `PUBLIC_ENABLED=1` to serve the site (anything else answers 503).

To refresh the registry from Robinhood's official list, run `npm run registry:sync` (add
`-- --dry-run` to only print the diff), review the changes and run the tests.

## Related repositories

- [xplowdie/b20-verify](https://github.com/xplowdie/b20-verify): a small command that rebuilds the
  checks of Coinbase's B20 tokens on Base from public data (MIT).
- [xplowdie/token2022-powers](https://github.com/xplowdie/token2022-powers): who can mint, freeze, pause
  and move Solana Token-2022 tokens, and what those keys did, from public chain data (MIT).

The token registry is in [`registry/`](registry/) here.

## Licenses

- Code: [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
- Registry data (`registry/data/`, `registry/sources/`): CC-BY-4.0.
