# token2022-powers

Who can mint, freeze, pause, move any holder's tokens and set the multiplier of Solana [Token-2022](https://solana.com/docs/tokens/extensions) mints, and what those keys did, from public chain data alone. No account, no database, no API key of ours.

[pegproof](https://pegproof.com) runs the same reading every 10 minutes for the tokenized stocks of xStocks and Ondo on Solana, watches their keys every minute, and publishes what it finds, with the transactions behind it, at https://pegproof.com. This repository is the same parsing and classification, as two commands anyone can run.

## What a Token-2022 mint lets its keys do

On Solana every Token-2022 token runs the same program; what an issuer can do is set in the mint's account, as an authority or an extension. One read of the account shows all of it:

| Power | Where it is set | What the holder of that key can do |
|---|---|---|
| Mint | mint authority | create new tokens |
| Freeze | freeze authority | freeze one holder's token account, and thaw it |
| Pause | pausable extension | stop every transfer, mint and burn of the token |
| Move or burn any holder's tokens | permanent delegate extension | transfer or burn tokens from any account, without the holder |
| Multiplier | scaled UI amount extension | change the multiplier wallets apply to balances (for splits and dividends), now or at a set time |
| Transfer hook | transfer hook extension | attach a program that runs on every transfer |
| Name and symbol | token metadata | change the token's name, symbol and metadata link |
| Where the name is read | metadata pointer extension | point wallets to another account for the token's name and symbol |
| Confidential transfers | confidential transfer extension | approve accounts for confidential transfers and set their auditor |

## Run it

Node 22 or later.

```sh
npm install
npm run read -- XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp
npm run read -- --file mints.txt --json
npm run uses -- <key> --since <signature>
```

- `read` prints one row per mint: program, the keys of each power, paused or not, multiplier, transfer hook program, supply. `--json` gives every field.
- `uses` lists what one key did in its transactions after the one you give: mints, burns and transfers (from its own accounts or another owner's), freezes, thaws, pauses, authority changes, multiplier updates, mints it helped create. A use is a Token-2022 instruction that names the key as its authority; whether the key signed itself, acted through a Squads multisig or through a program is shown as `via`. `--mints` marks which mints are on your own list.
- `RPC_URL` overrides the public endpoint (`https://api.mainnet-beta.solana.com`), which allows about 100 requests per 10 seconds; the commands wait 250 ms between calls.

## What it does not tell you

- Whether a key is safe, or what the issuer intends. It reads what the keys can do and what they did.
- A burn or transfer "from another owner's account" may be the permanent delegate or a delegate the owner approved: the instruction does not say which.
- `uses` sees a transaction only when the key is one of its accounts. A key named only inside an instruction's data (for example the new key in an authority change, or a freeze key set when a mint is created) is not in that key's own history.
- Classic SPL Token mints (the older token program) are read by `read`, but `uses` counts only Token-2022 instructions.

## Example: AAPLx, read on 1 December 2026

`npm run read -- XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp` at slot 476,224,384:

| Power | Key |
|---|---|
| Mint | `7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj` |
| Freeze and pause (not paused) | `JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs` |
| Permanent delegate, transfer hook (no program set), name and symbol | `5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq` |
| Multiplier (1.00380230… since 12 Nov 2026) | `S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS` |

Supply: 153,760.30402467 AAPLx.

## Tests

`npm test` runs the parsing and classification against real transactions recorded from mainnet (mints, an Ondo swap that burns USDon and mints a stock token, a freeze and thaw through Squads, an authority change, a token creation) and four edited ones marked `_synthetic` where no real example was found (pause, resume, a multiplier update, a transfer from another owner).

## License

MIT. Maintained by pegproof, contact hello@pegproof.com.
