# b20-verify

Rebuild [pegproof](https://pegproof.com)'s checks of Coinbase's B20 stock tokens on Base from public data alone: Coinbase's published token list, the chain's logs and the chain's state at one block. No account with pegproof, no database, no API key of ours.

pegproof runs the same checks every 10 minutes and publishes what they find, with the transactions behind it, at https://pegproof.com. This repository is the same filters, decoding and checks, as a command anyone can run to get the same answer.

## What it checks

For each token on Coinbase's list (`https://api.coinbase.com/v1/tokenized-stocks`) that has been minted:

| Check | Question | How |
|---|---|---|
| Supply | Does `totalSupply()` equal every mint minus every burn since the first B20 token (block 48,379,216)? | Logs vs state at the chosen block |
| Mint path | Did every mint go through Coinbase's supply manager (`0xd1ca…664c`), with its `Created` event in the same transaction? | Logs |
| Allowance | Which callers may ask the supply manager to mint, how much per interval, and how much a full refill allows in any window of that length? | Logs |
| Roles | Who holds `MINT_ROLE`, the admin role and the other roles, as granted and revoked on-chain? | Logs |
| Multiplier | Was every change of the share multiplier made inside an on-chain `Announcement` naming Coinbase's corporate action (same transaction, not advance notice), and when did it take effect? | Logs |
| Administrative events | Pauses, blocklist and policy changes, upgrades and the other administrative events, each with its transaction | Logs |

What it does not check: the shares held by Coinbase's custodian, prices, or the legal terms of the tokens. On-chain issuance facts only.

## Run it

Node 22 or later, and a free HyperSync API token from [Envio](https://envio.dev): the command reads Base's logs through HyperSync.

```sh
npm install
HYPERSYNC_TOKEN=<your token> npm run verify -- --aave-only --at 62431888
```

- `--aave-only`: the 8 tokens Aave assesses as collateral (AAPLc, AMZNc, GOOGLc, METAc, MSFTc, NVDAc, SPCXc, TSLAc). Without it, every minted token on the list.
- `--at <block>`: the Base block to read the state at. Without it, the latest block.
- `BASE_RPC` and `HYPERSYNC_URL` override the public defaults (`https://mainnet.base.org`, Base's HyperSync endpoint).

It prints the summary as Markdown on stdout and its progress on stderr. With the 8 tokens it makes 2 RPC calls and about 60 HyperSync requests, and takes about 10 minutes.

## Expected output at block 62,431,888

Run on 2026-11-26 (pegproof's own run gave the same values on all 48 fields):

| Token | Supply vs mint/burn history | Mints without Created | Mint allowance per caller | MINT_ROLE holders | Multiplier changes without an announcement | Administrative events |
|---|---|---|---|---|---|---|
| AAPLc (Aave) | match (diff 0) | 0 of 591 | 0x06fb…aba8: 15,500 / 24 h, up to 31,000 per 24 h | 1: 0xd1ca…664c | 0 of 1 | 149 |
| AMZNc (Aave) | match (diff 0) | 0 of 756 | 0x06fb…aba8: 19,100 / 24 h, up to 38,200 per 24 h | 1: 0xd1ca…664c | 0 of 0 | 147 |
| GOOGLc (Aave) | match (diff 0) | 0 of 1798 | 0x06fb…aba8: 15,700 / 24 h, up to 31,400 per 24 h | 1: 0xd1ca…664c | 0 of 1 | 147 |
| METAc (Aave) | match (diff 0) | 0 of 977 | 0x06fb…aba8: 8,200 / 24 h, up to 16,400 per 24 h | 1: 0xd1ca…664c | 0 of 1 | 149 |
| MSFTc (Aave) | match (diff 0) | 0 of 452 | 0x06fb…aba8: 10,300 / 24 h, up to 20,600 per 24 h | 1: 0xd1ca…664c | 0 of 0 | 147 |
| NVDAc (Aave) | match (diff 0) | 0 of 1076 | 0x06fb…aba8: 24,000 / 24 h, up to 48,000 per 24 h | 1: 0xd1ca…664c | 0 of 1 | 149 |
| SPCXc (Aave) | match (diff 0) | 0 of 689 | 0x06fb…aba8: 37,000 / 24 h, up to 74,000 per 24 h | 1: 0xd1ca…664c | 0 of 0 | 147 |
| TSLAc (Aave) | match (diff 0) | 0 of 390 | 0x06fb…aba8: 14,300 / 24 h, up to 28,600 per 24 h | 1: 0xd1ca…664c | 0 of 0 | 147 |

"Up to … per 24 h": the supply manager refills each caller's allowance linearly over the interval, so a caller that waits a full interval and then mints the configured amount can mint about twice that amount within one window of the interval's length.

## Tests

```sh
npm test
npm run typecheck
```

The tests cover event decoding, the six checks, the HyperSync and RPC readers and the summary, on fixed fixtures; they need no network.

## License

Code: MIT (see LICENSE). The data it reads belongs to its sources: Coinbase's published list and the Base blockchain.
