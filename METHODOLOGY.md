# Methodology

pegproof reads tokenized stocks on-chain and looks for things worth checking. Each finding is published with the
transactions behind it. This page says what is read, how often, and what it does not claim.

## What is read

Every figure comes from contract logs and `eth_call` or RPC reads on the chain itself. None comes from a private
feed or an issuer's API. Issuers' published token lists are read only to know which contracts to watch.

| Chain | Issuer | What | How often |
|---|---|---|---|
| Robinhood Chain (4663) | Robinhood | every mint and burn of the Stock Tokens on Robinhood's list, and every transfer to or from Robinhood's issuing addresses; the role registry's grants, revokes and upgrades; each token's multiplier | every 10 minutes |
| Base | Coinbase (B20) | supply against mints and burns, mints against the supply manager's records, mint rate against its allowance, role holders, seizures and pauses | every 10 minutes |
| Solana | xStocks, Ondo | each listed Token-2022 mint's powers (mint, freeze, pause, permanent delegate, transfer hook, metadata and where it points, confidential transfers) and who holds them | every 10 minutes; the keys that hold them, every minute |

New Robinhood tokens are added the day Robinhood lists them.

## Full-history reconciliation

About once an hour, each Robinhood token's whole mint and burn history is added up and compared with its supply at a
stated block. The sum must equal the supply exactly: amounts are summed as integers in raw token units, never in
floating point. A newly listed token is compared once its history since launch is loaded.

<details>
<summary>The five platform addresses</summary>

Five platform addresses anchor the issuance picture:

- emission `0xcfaece2151502da2a21d47234ae1f08618a60a94`, which received the mints up to block 90,479,585
- emission `0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616`, which receives them from block 92,178,167
- mint and burn contract `0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8`, which mints to itself and burns from itself
  from block 117,033,203
- SGOV replicator contract `0x13643b89b19245201b29d556edde5cf18f749c08`, which has minted SGOV to itself and burned
  it from itself from block 101,504,011
- redemption `0xa8553db0049fc6843c0d00d0efc08d31848e3c74`

The two emission addresses are copies of the same contract, so both are treated as the issuer's. The mint and burn
contract and the SGOV replicator were given their roles by the admin of Robinhood's role registry (blocks
111,198,217 and 111,198,347; 95,361,240 and 95,363,462), so a mint to them or a burn from them is expected.

</details>

## What raises a check

These rules run on every new read. A hit is looked at before anything is published.

| Rule | What it looks for |
|---|---|
| **R0** | the event ledger disagrees with chain state read again: a check on pegproof itself, not on the issuer |
| **R1** | an issuance, redemption, mint or burn far outside that token's own history |
| **R2** | a mint or burn outside the known emission and redemption addresses |
| **R3** | an outflow from a known treasury to an address the token has never dealt with |
| **R4** | a multiplier decrease between consecutive snapshots |
| **R5** | an address receiving 3 or more mints inside a rolling window |
| **Roles** | a grant, revoke, block, pause or code upgrade in Robinhood's role registry |
| **Multiplier** | a Robinhood multiplier change of 10% or more either way, a scheduled change cancelled, or a multiplier set directly |
| **Solana** | a watched key acts, or a power moves to another key |
| **Coinbase** | a mint without the supply manager's record, a seizure, a pause, a role change |

## Look-alikes

Once a week, DEX listings on Robinhood Chain are searched for contracts that copy a listed token. A contract is a
look-alike when its `symbol()` is exactly the ticker and its `name()` carries Robinhood's suffix, "Robinhood Token",
whole or cut short. The same ticker with the company's name is catalogued as unclassified, because such a name can
belong to another issuer's product. Nothing is classified before its name and symbol are read on-chain. The
catalogue is `registry/data/known_impostors.json` in the source.

## What this does not claim

- **It does not verify backing.** Whether shares exist in a custodian's account is off-chain. pegproof reads
  issuance, not collateral.
- **It is not financial advice,** and a finding does not assert wrongdoing.
- **No finding is not a clean bill of health.** The rules cover the behaviours stated here; anything else is
  unobserved, not cleared.

## Verifying independently

Every finding lists its transactions. Open them on a block explorer, or read the same logs and calls from any node.
Reads at a past block need an archive node; the public Robinhood Chain RPC keeps recent state only. The code that
does the reading is open source: [github.com/xplowdie/pegproof](https://github.com/xplowdie/pegproof).
