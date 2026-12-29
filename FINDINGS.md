# Findings

What pegproof's checks found on-chain, newest first. Each entry lists the transactions, so anyone can re-check it
on a block explorer without trusting pegproof. An entry says what happened. It does not judge whether it was
right.

## 2026-12-29: Three chains, ten changes since May in who can mint, pause or take tokenized stocks

An issuer's keys decide who can mint, burn, pause, block or take its tokens. These are the changes our records hold,
after each issuer's first setup, newest first. Dates are UTC:

| Date | Issuer, chain | What changed |
|---|---|---|
| Dec 15 | xStocks, Solana | Seven powers, among them freeze, pause and permanent delegate, moved from two multisigs to two plain addresses (entry of December 15) |
| Dec 7 | Robinhood, Robinhood Chain | Five more keys can mint every token (entry of December 7) |
| Nov 19 to 20 | Coinbase, Base | A second key could pause redemptions of the SNDK token, for about 17 hours. It paused them 23 seconds after it got that power |
| Nov 10 | Robinhood, Robinhood Chain | A second contract can mint and burn every token |
| Oct 22 | Robinhood, Robinhood Chain | A first contract can mint and burn every token |
| Oct 15 to 19 | Coinbase, Base | The key that requests mints was replaced on the NOK, SONY and ARM tokens, then put back |
| Oct 5 | Coinbase, Base | The admin key gave itself four powers over the DKNG token, among them seizure, took 0.0129 tokens from two accounts and gave the powers up, all within 7 minutes |
| Sep 25 to 28 | Coinbase, Base | The key that could already pause 13 tokens can also pause redemptions, on those tokens and more |
| Sep 3 | Coinbase, Base | A key can pause and unpause 13 tokens |
| Aug 11 | Coinbase, Base | The code of the contract that mints and redeems was replaced |

Read from the first event of Robinhood's role registry (May 21), from July 9 on Base, and from December 2 on Solana, where we
saw no change at Ondo. Not read: xStocks and Ondo on Ethereum and BNB Chain, other issuers, and, apart from
the entry of December 15, who signs for a multisig.
Left out: test tokens, a token's first day, a key that already held a power getting it on more tokens, and two of Coinbase's
roles, `METADATA_ROLE` and `OPERATOR_ROLE`. Also left out: on June 30 Robinhood's admin gave the mint role to the address `0x…dead` and took it
back 17 minutes later ([given](https://robinhoodchain.blockscout.com/tx/0x4e47b94609a6617055978bdf6863bf69430195dab738f8c107de842e06d59c52), [taken back](https://robinhoodchain.blockscout.com/tx/0xb7d3455d0cf9f87ecd2c9f92fd8b10ec5eb4e12330db4e6988d777073aa6e69e)). The chain does not say why any of these changes was made.

- Robinhood, October 22: [`0x13643b89b19245201b29d556edde5cf18f749c08`](https://robinhoodchain.blockscout.com/address/0x13643b89b19245201b29d556edde5cf18f749c08), [mint](https://robinhoodchain.blockscout.com/tx/0x50d52c88de0912bade41f9daa8ef7f4c54d15d434558c77b2a3f829aaa0ab6aa), block 95,361,240, and [burn](https://robinhoodchain.blockscout.com/tx/0x35867d73c0148dd45fc2df598134d4f117be761ccd592e8a5789543fc62b786b), block 95,363,462
- Robinhood, November 10: [`0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8`](https://robinhoodchain.blockscout.com/address/0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8), [mint](https://robinhoodchain.blockscout.com/tx/0x22acf518ca5ee12bbeae55db920fb4ebfff6636ebc104c7e13d13827c0d66bc7), block 111,198,217, and [burn](https://robinhoodchain.blockscout.com/tx/0x90386b2ce9154a6f68f65be96835462573be5e886813ea757ed6f10c29f607e4), block 111,198,347
- Coinbase, November 19 to 20: [`0xe6cb3c8fd23c66e26e091b4fc0c0b5abd8dd8c37`](https://basescan.org/address/0xe6cb3c8fd23c66e26e091b4fc0c0b5abd8dd8c37), [added](https://basescan.org/tx/0xc9c9fad02b58c7415c4da19bb2bbf652b84b9737cdc72417ab81ebf12b32c53d) 21:08, [paused redemptions](https://basescan.org/tx/0xfe747e10670f06c182d421164908c5b573f24894851076137a2cf4935bf8d54e) 21:09, [removed](https://basescan.org/tx/0x4d0f17645b3d1cc5daac43dafe7db79bd2149753d99035f2d4708a85c3a942d0) 14:33
- Coinbase, October 15 to 19: [`0x80ddf07b2f63c7ec19a1b6a27a8e1ede1f32d1f8`](https://basescan.org/address/0x80ddf07b2f63c7ec19a1b6a27a8e1ede1f32d1f8) in place of [`0x06fb2c28169d9f82d32339bc652b66558fababa8`](https://basescan.org/address/0x06fb2c28169d9f82d32339bc652b66558fababa8).
  On NOK: [new key added](https://basescan.org/tx/0x5f8715aa06e6d5fa51be7614fbc976a05c510251efb52b214db49bfc5a5be9f0), [old key removed](https://basescan.org/tx/0xd203f82c6870b8c3c989d4b7380deb1279b9723ffa7b9a195432d5359025f1ca), [old key added back](https://basescan.org/tx/0x03978db2fcf2182e1c9743b4d0c4c663ea103d840958e3e3e86459ca75737d12), [new key removed](https://basescan.org/tx/0x9b2bb6fae67244ab3fde9deca783afcab0f6ce31f21a1ef2fe5de159b3349ce5).
  On SONY: [new key added](https://basescan.org/tx/0xceffb992ea6f12fcabd6cfe36817d84df3d53cbfc47584bf83dec38733a111d2), [old key removed](https://basescan.org/tx/0x6f9a3a51decc45574b9794b67b8dc118b671ba2c4170cc87668e92da3fb2b470), [old key added back](https://basescan.org/tx/0xc1d3e4bdaedba0f4deb8a64a956a604a72abf64768ea57ab4f36090c880135e2), [new key removed](https://basescan.org/tx/0xb938586b2214f0a8eecedfbe842be145a24cbf149b7cb20276bbc87a6c3aae3b).
  On ARM: [new key added](https://basescan.org/tx/0xa8a4a599611a30b4355df2a245bd351425f1a1566a5f7bab1a858244f3bab5b6), [old key removed](https://basescan.org/tx/0xb551b6a21fccc88621ec50bbe5e4a613ed07c4899ca6b220c01ae738342b963b), [old key added back](https://basescan.org/tx/0x88388ae04d76c1a6a0b2a724120cd7da40d73ff9503aa9b259892609d08bb7a5), [new key removed](https://basescan.org/tx/0xe178137dd688d9e66343c4d5a7c7d926742ce7149bcc5cbeb830ca4aee52890b)
- Coinbase, October 5: [`0x38467be00970af18076fd08f6b4cf38ba91572b1`](https://basescan.org/address/0x38467be00970af18076fd08f6b4cf38ba91572b1), [seizure power granted](https://basescan.org/tx/0x517b4cc9e7073802b8df754475b4f872054c5e50725f88a81dcf4bc6d457d5ee) 18:02:09, seizures of
  [0.01290264](https://basescan.org/tx/0x243155cd747c9ff91be2795db6b0a5e1c0030de66833836832b6a22d666c88e8) and [0.00000045](https://basescan.org/tx/0x385465d3feea566163acf0de90c4524914411d712c788eeae05a219a83703a6a), [seizure power revoked](https://basescan.org/tx/0x98a95d6dcf2170cbf7a78e7780896de4097b9d05cde502587da9d77318de0178) 18:08:49. Bitquery reported it in [its review of November 4](https://bitquery.io/investigations/tokenized-stocks-issuer-powers)
- Coinbase, September: [`0x2fb501c548aa3fe46811855c69be64ce72aebcdd`](https://basescan.org/address/0x2fb501c548aa3fe46811855c69be64ce72aebcdd), [first pause grant](https://basescan.org/tx/0x48f256a88d2607dfc905814df0e05eff0a065bfa61f8caad80d6ca8f0b557832), September 3; [first redemption pause grant](https://basescan.org/tx/0x781f54e0131e136007b9d1ce1dde3ccef885e65dfd2be6e69fcbb4b7184cb9d4), September 25
- Coinbase, August 11: [code replaced](https://basescan.org/tx/0x83f06c00edad0bcdbeec4da9495172260fa9cf38555640f25b5b151e75254172) on [`0xd1ca4dacdf3231011d175351f1f02d15c7c5664c`](https://basescan.org/address/0xd1ca4dacdf3231011d175351f1f02d15c7c5664c)

## 2026-12-18: Solana and Robinhood Chain, Ondo credited about 98% of a Treasury fund's payout, xStocks and Robinhood about 70%

Three iShares Treasury bond funds went ex-distribution on December 18 and paid on December 23. The whole payout was
income: $0.334192 per share for SGOV, $0.325641 for TLT, $0.266209 for SHY.

A token's multiplier is the number of shares behind it, and it rises when a payout is credited. The share of the payout
credited is the rise, times the fund's closing price on December 17, divided by the payout:

| Fund | Close, Dec 17 | Ondo (Solana) | xStocks (Solana) | Robinhood Chain |
|---|---|---|---|---|
| SGOV | $100.58 | +0.325876%, 98.1% | +0.232585%, 70.0% | +0.230705%, 69.4% |
| TLT | $80.58 | +0.396711%, 98.2% | +0.282885%, 70.0% | no token |
| SHY | $81.36 | +0.320772%, 98.0% | no token | +0.227194%, 69.4% |

The closing price is the one Kraken's xStocks FAQ names. Ondo and Robinhood may use another, which would change
their shares slightly. Ondo's documentation says 30% is withheld on US fixed-income ETFs, but that income from US
Treasury bonds is considered exempt. The same FAQ says 30% is withheld on US-listed xStocks and names no exemption.
We found no rate in Robinhood's token documentation.

- The funds: [SGOV](https://www.ishares.com/us/products/314116/ishares-0-3-month-treasury-bond-etf), [TLT](https://www.ishares.com/us/products/239454/ishares-20-year-treasury-bond-etf), [SHY](https://www.ishares.com/us/products/239452/ishares-13-year-treasury-bond-etf), Distributions table
- Ondo, all three funds in [one transaction](https://solscan.io/tx/2TERzvD2zFS9iDNaiM6dyHShzn4hJoY4CbMooAoWuY5VJm35r94NMxMB5CfhBPSK9z6P1GqiKYyWScRUTU5U8nWP), Dec 18 01:04 UTC
- xStocks: [SGOVx](https://solscan.io/tx/vxjg16uTy9AFCRMprv9G9uPdJ9j4CRghWd5p5w2soqseSKunAiC88xy1v4NHXSUTBczNZinpzQXmyxTNQU2xBSv), set Dec 18 03:46 UTC; [TLTx](https://solscan.io/tx/LPFJ4ZoHnNvHLKPvrtaKFQcquUjT8NNh5MU6hmqdufAsZUSGGE7PdmxeWdZ9XgBvvGYkZsLyYYydC7eq1qtCW1F), set Dec 18 12:28 UTC
- Robinhood: [SGOV](https://robinhoodchain.blockscout.com/tx/0xc3392d248cf1b79eb36478be6e4fb47e00b37b76caf141d43390b59dac83a4be), block 140,747,355; [SHY](https://robinhoodchain.blockscout.com/tx/0x7c17870ddce34da51ff0e3e7a1b0ae6057bbca77b4eb1fc6e6f0e41ee28f47c2), block 142,979,546
- What the issuers say: [Ondo, fees and taxes](https://docs.ondo.finance/ondo-stocks/fees-and-taxes), [Kraken, xStocks FAQ](https://support.kraken.com/articles/xstocks-faq)

## 2026-12-17: Robinhood Chain and Solana, Robinhood's TSM multiplier rose twice around one dividend, and its PR credit was 47% of the payout

A token's multiplier is the number of shares behind it, and it rises when a dividend is credited. The share credited is
the rise, times the stock's closing price the day before, divided by the dividend. For TSMC (TSM) and Permian Resources
(PR), Robinhood and xStocks credited the same dividends at different sizes:

| Dividend | Per share | Close used | Robinhood Chain | xStocks (Solana) |
|---|---|---|---|---|
| TSM, ex-date Sep 16 | $1.096251 | $413.75 (Sep 15) | +0.146302%, 55.2% | +0.211382%, 79.8% |
| TSM, second rise on Oct 5 | none found | $472.78 (Oct 2) | +0.126370%, 54.5% of the September dividend | none |
| TSM, ex-date Dec 10 | $1.06012 | $341.43 (Dec 9) | +0.168898%, 54.4% | +0.245457%, 79.1% |
| PR, ex-date Dec 17 | $0.16 | $19.12 (Dec 16) | +0.392513%, 46.9% | +0.585774%, 70.0% |

- **TSM, October 5.** TSMC lists no ex-dividend date between September 16 and December 10. In dollars the two rises are close,
  $0.605 and $0.597 per share, and the second was not reversed. We found no explanation from Robinhood.
- **TSM, tax.** TSMC gives the September dividend as $1.096251 per ADR, or $0.866038 (79%) after the tax withheld at source.
  xStocks' credit is close to that net amount; each of Robinhood's is about 70% of it.
- **PR.** In September, for the same $0.16, Robinhood credited 68.5% and xStocks 70.0%. We found no reason for the lower
  December credit.

TSMC's page still gives the December dividend as about $1.08; $1.06012 is StockAnalysis' figure. The price Robinhood
uses is not public, and another price changes its shares slightly.

- Robinhood, TSM: [September 16](https://robinhoodchain.blockscout.com/tx/0x53888b0500828784f8eb5e98b22e2becf1e5d9b00d4e48c26d0b440e08f34037), block 64,062,939; [October 5](https://robinhoodchain.blockscout.com/tx/0x3ec41fca900ab92c68ff37c424fe16f0840ccb64fd62d14b1a05172b27dae3fd), block 80,347,763; [December 10](https://robinhoodchain.blockscout.com/tx/0x960c0afc20d8757cd03ae4c10ddb7ffb5a3739c434ce2b5547a25cd3e28c4f13), block 134,330,147
- Robinhood, PR: [December 17](https://robinhoodchain.blockscout.com/tx/0xf06e124f80a19bde4a4c4e58074cdf4ab83cb95a304566e2fc9b338ab4e8214d), block 139,933,784
- xStocks, TSMx: [set Sep 15 20:31 UTC](https://solscan.io/tx/3L5g1cN377V8DX68TzFSA5gGxL6Xex7TaUjHecaoAx16cYW6fVHKXzYsqMGnvaQoizkFWHYDZcQHPt18nW6NdVQF), [set Dec 9 21:21 UTC](https://solscan.io/tx/533AtAuH2GL3PGWxnrX6cdkzUEyZdXf2jWzLVVVmhJncrCm5Ejk7FfcDiELD4kQXFyT2QidPZqvZbPR23ZWyk9CG)
- xStocks, PRx: [set Dec 16 21:35 UTC](https://solscan.io/tx/32vSkWckywgHcE97RoCvbDRBsEw1AU9ogkYb4xbXbM5nYbGuAA2xBtmyMu4Pyz2Sa84kw2irdbuVLoNmbH7GSNir)
- The dividends: TSMC for [September](https://investor.tsmc.com/english/dividends/1q26) and [December](https://investor.tsmc.com/english/dividends/2q26); StockAnalysis for [TSM](https://stockanalysis.com/stocks/tsm/dividend/) and [PR](https://stockanalysis.com/stocks/pr/dividend/)

## 2026-12-15: Robinhood Chain and Solana, each issuer credited the EWY and EWT distributions at a different size

Two iShares country funds went ex-distribution on December 15, both with capital gains in the payout. Both paid on
December 18. From each fund's data file on its iShares page:

| Fund | Per share | Income | Short-term gains | Long-term gains |
|---|---|---|---|---|
| EWY (South Korea) | $16.081677 | $5.981802 | $10.099875 | 0 |
| EWT (Taiwan) | $7.451998 | $1.670209 | $2.319082 | $3.462707 |

A token's multiplier is the number of shares behind it. How each issuer moved it, with nothing pending on Robinhood's
side on December 21:

| Token | Multiplier, from 1 to | In effect from (UTC) |
|---|---|---|
| EWY, Ondo (Solana) | 1.093401 | Dec 15 01:04 |
| EWY, xStocks (Solana) | 1.102439 | Dec 15 02:39, the time it was set (its effective time says 02:00) |
| EWY, Robinhood Chain | 1.023260, then 1.077152 | Dec 16 01:15, then Dec 17 01:15 |
| EWT, xStocks (Solana) | 1.086272 | Dec 15 02:05 (set at 01:47) |
| EWT, Robinhood Chain | 1.016245 | Dec 16 01:15 |

Ondo has no EWT token on Solana.

Robinhood's EWY token is priced by a Chainlink feed that includes the multiplier. On December 15 the feed went from
139.69 at 00:45 UTC to 120.40 at 01:18 UTC. It read 116.74 at 01:09 UTC on December 16, before the first change, and
119.37 at 01:16 UTC, after it. We found no statement from the issuers on how they set these amounts.

- The funds: [EWY](https://www.ishares.com/us/products/239681/ishares-msci-south-korea-etf) and [EWT](https://www.ishares.com/us/products/239686/ishares-msci-taiwan-etf), data file, Distributions sheet
- Robinhood's EWY token [`0x7f0abef0c07280f82c6a08ead09ded6bae2c13fc`](https://robinhoodchain.blockscout.com/address/0x7f0abef0c07280f82c6a08ead09ded6bae2c13fc): [1.023260](https://robinhoodchain.blockscout.com/tx/0x610d8a8a6c32d890c700aa620b4ff60a58be36c7f6b0c3143f0728278054b384), block 139,110,111;
  [1.077152](https://robinhoodchain.blockscout.com/tx/0xa7c90f640c56fdb8a10eb941a2d1f06b6b05486e49598e4a8d3571a7d2590d5b), block 139,933,758
- Robinhood's EWT token [`0x1c690498150252222c275a5ced69d3a6b1f52d5e`](https://robinhoodchain.blockscout.com/address/0x1c690498150252222c275a5ced69d3a6b1f52d5e): [1.016245](https://robinhoodchain.blockscout.com/tx/0xaa31d233b5ef21041f74b23e80abde399bc594a7faf482d9d0a44dca146c32b9), block 139,110,139
- All three Robinhood changes were sent by [`0x92905e8d0e2301ba143215b8d86d63ffd4188143`](https://robinhoodchain.blockscout.com/address/0x92905e8d0e2301ba143215b8d86d63ffd4188143)
- The EWY feed [`0xefdf54610b62a7753ec30bdc380847c12d32e1d1`](https://robinhoodchain.blockscout.com/address/0xefdf54610b62a7753ec30bdc380847c12d32e1d1) ("Robinhood EWY / USD"); its aggregator's updates:
  [139.69](https://robinhoodchain.blockscout.com/tx/0xa85d91adcf4adb1dbc5801c596876b8359db6432a29b0437fa184ea3b8047de2),
  [120.40](https://robinhoodchain.blockscout.com/tx/0xb7af4f29602491f93f9cc64ce9594f7a077bb2263788a5aa7ea2efaacb81d523),
  [116.74](https://robinhoodchain.blockscout.com/tx/0x71d9d8f488eec7bffe6e978f90875005d29c711c063051b6456a163786e0bfd9),
  [119.37](https://robinhoodchain.blockscout.com/tx/0xf4474c2560f23115cc85d787128fb1c53a5ff1a23e1bbfd2851fcb4823bb8edc)
- xStocks EWYx [`XswenHXJtDWYMh89uRYx2tZcABxwXSn7j3jidDPS1Yo`](https://solscan.io/token/XswenHXJtDWYMh89uRYx2tZcABxwXSn7j3jidDPS1Yo): [set 02:39 UTC](https://solscan.io/tx/23mfo9tQ7jnH5hrwc3FMHXCmjonutVQucCKmsRKcgU1b4n9riDn8wH5iuhudb6cPcqRLLGyYZTWnPxfUz31RkDYT)
- xStocks EWTx [`XsM8hCeX916xAiVLCeFwxmVpTNYq14rjM8h8Ha2UiTe`](https://solscan.io/token/XsM8hCeX916xAiVLCeFwxmVpTNYq14rjM8h8Ha2UiTe): [set 01:47 UTC](https://solscan.io/tx/3SG7d8NsFEiowE8SXLtFtKPMHUoY4oKRntD3QhoArt3jQTZrh2WhxLB4mz52RpzPd2aRNCoU5uLPEgo72iZvaHCP)
- Ondo EWYon [`C8pSaSgjkiTWixS3GM6Hxd6HKnKrgAbY9WDgfVeondo`](https://solscan.io/token/C8pSaSgjkiTWixS3GM6Hxd6HKnKrgAbY9WDgfVeondo): [set 01:04 UTC](https://solscan.io/tx/48bcn4rrAE3qUm2pdkjcYaR41kNMHvUJ2mYH8SCYofacyqNMreWTNP8y3J2nswkU6tTmd1wrri53zZvdD1pzDWhS)

## 2026-12-15: xStocks on Solana, seven issuer powers moved from two multisigs to two plain addresses

On December 15, on every xStocks mint, seven powers moved out of two Squads multisig vaults to two plain addresses:
the permanent delegate (it can move or burn any holder's tokens), the transfer hook, the metadata pointer, the
metadata update authority, the confidential transfer authority (it approves accounts for confidential transfers and
sets their auditor), freeze and pause. Three signers approved each move. The two new holders are points on the
ed25519 curve with no account (read on December 16 and 17), so neither is a multisig vault. Whether either sits in
MPC custody cannot be seen on-chain. We found no announcement.

- Permanent delegate, transfer hook, metadata pointer, metadata update, confidential transfer: from vault
  [`5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq`](https://solscan.io/account/5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq) of Squads multisig [`Dsm8Dmh6ip3pc19G3oB3FBc2Kx7A9sQBSA2akD2Jraot`](https://solscan.io/account/Dsm8Dmh6ip3pc19G3oB3FBc2Kx7A9sQBSA2akD2Jraot)
  to [`FKyWvdEc677LgDJj7aZaPuq2GAe2RCcdqmk3R2NcoxPC`](https://solscan.io/account/FKyWvdEc677LgDJj7aZaPuq2GAe2RCcdqmk3R2NcoxPC). Proposal 14, a batch of 796 transactions, executed 21:34 UTC.
  [Example transaction](https://solscan.io/tx/jSm9F5LzYqB33m6GGz49iYMYPv3fdgx2H5Dm7y6ZCusnunY1kTh9ixyWAq2eEW8vtCwVDyP5bfm2b3pe5SkVM1C).
- Freeze and pause: from vault [`JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs`](https://solscan.io/account/JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs) of Squads multisig
  [`8gep9m2BmCqz4qCQMcqZoqnaGedXgRWehFYhKaPuiu8X`](https://solscan.io/account/8gep9m2BmCqz4qCQMcqZoqnaGedXgRWehFYhKaPuiu8X) to [`91XxqBuCppj6vL9zTqjB651Fb6GoNgv2NU4o7aAueZ8c`](https://solscan.io/account/91XxqBuCppj6vL9zTqjB651Fb6GoNgv2NU4o7aAueZ8c). Proposal 482, a
  batch of 266 transactions, executed 19:17 UTC.
  [Example transaction](https://solscan.io/tx/44GaiHxNE6EJJginFVT6YjVNB4bfUGL4P14nmBCCiz9gjDVA9Ao9JjgrGL8fDiq5o5DrKek75MsyoQbCxC4Kz3f3).
- The delegate multisig needed 2 of 3 signatures with no time lock until December 2, then 3 of 4, with a 2-hour
  time lock from December 8.
- Unchanged: the mint authority [`7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj`](https://solscan.io/account/7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj), one key before and after.
- A mint created on December 16 got the two new addresses from the start
  ([transaction](https://solscan.io/tx/M6Y3zEAfqZkbjEk5Y49bQYuMSjiNpXvwuhJrWakXtTqXmBEb5PFQzVr4d21mAMdtEX1CZC96MQfRwJxRyTfRAiX)).
- Corrected on December 17: the first version counted six powers and left out the confidential transfer authority.

## 2026-12-07: Robinhood Chain, five more keys can mint every Robinhood Stock Token

On December 7, between 23:14 and 23:15 UTC, the admin of Robinhood's role registry
([`0xd6f8378f8e440c65f8382f5f2728c78dfd55b66d`](https://robinhoodchain.blockscout.com/address/0xd6f8378f8e440c65f8382f5f2728c78dfd55b66d)) granted `MINTER_ROLE` to five new addresses. Before that, one key
([`0x2b94105fff37630f98e1f24811dad588fc5c3a87`](https://robinhoodchain.blockscout.com/address/0x2b94105fff37630f98e1f24811dad588fc5c3a87)) and two platform contracts held it. The mint has no cap. The 40 most
recent mints, read on December 16, were all sent by the five new keys and went to the same emission addresses as
before, so every token's supply still matches its mint and burn history.

- Role registry: [`0xe10b6f6b275de231345c20d14ab812db62151b00`](https://robinhoodchain.blockscout.com/address/0xe10b6f6b275de231345c20d14ab812db62151b00). Re-check with `hasRole(MINTER_ROLE, address)`.
- [`0x66cb0257e17a70f3dd47bd640e120d435ff4f1dc`](https://robinhoodchain.blockscout.com/address/0x66cb0257e17a70f3dd47bd640e120d435ff4f1dc), granted at block [132,625,640](https://robinhoodchain.blockscout.com/tx/0x106aefe31df100cc0f4390576df8f82da4d2eb32cbb70afc55de404b76896003)
- [`0x5fba9f0fcb897d1a9ac3510c1b7943a1663c9fd1`](https://robinhoodchain.blockscout.com/address/0x5fba9f0fcb897d1a9ac3510c1b7943a1663c9fd1), granted at block [132,625,742](https://robinhoodchain.blockscout.com/tx/0xcb71fd412c8101349d22b51ff917cb29fa0417dd6cca688abd3a1ea1943279e9)
- [`0x48cca0b93a82b001e63f27fd55a74ec5bf5aadb0`](https://robinhoodchain.blockscout.com/address/0x48cca0b93a82b001e63f27fd55a74ec5bf5aadb0), granted at block [132,625,886](https://robinhoodchain.blockscout.com/tx/0x98a8ac784035dfef4ec208bab59e50f63eb07af4f8c631e7c792396132ce5aab)
- [`0x676d0de611b0ac8b95c4f4875eccbd0c0b54c230`](https://robinhoodchain.blockscout.com/address/0x676d0de611b0ac8b95c4f4875eccbd0c0b54c230), granted at block [132,626,036](https://robinhoodchain.blockscout.com/tx/0x4085cd7a5f8678fdfb9a294872db95d7cb35ef91bc009d1c70c5e468a0b253f3)
- [`0x050fdd80c8841e51ac84b8515fe9a5ce0d84b2cf`](https://robinhoodchain.blockscout.com/address/0x050fdd80c8841e51ac84b8515fe9a5ce0d84b2cf), granted at block [132,626,140](https://robinhoodchain.blockscout.com/tx/0xaf28581f1df3f20405b44f52e88b8df9cdc96896951f29e33136a87393579055)

## 2026-11-21: Robinhood Chain, 54 wallets made 99% of the trades behind $1.56 million of volume in two look-alike ANT tokens

On November 21, the day after Robinhood listed its Anthropic token (ANT), two other contracts named "Anthropic" with the
ticker ANT opened pools on Uniswap v4. Neither is on Robinhood's list. On November 22 DexScreener showed $911,930 and
$644,120 of 24-hour volume for them. From every swap in the two ETH pools:

| | [0x1C4B…647B](https://robinhoodchain.blockscout.com/address/0x1C4B5f6587EDC3dB65C6c39FEF7DfF6d072D647B) | [0x318f…3701](https://robinhoodchain.blockscout.com/address/0x318fDA96655534e825aCdC5046AC7aa39B6b3701) |
|---|---|---|
| Put into the pool at the start | 11 ETH | 13 ETH |
| Swaps | 5,382 | 4,253 |
| Made by wallets with more than 100 swaps each | 5,321, by 30 wallets | 4,239, by 24 wallets |
| Those wallets' net result | -27.22 ETH | -14.81 ETH |
| Every other wallet's net result | -0.28 ETH, 34 wallets | -0.02 ETH, 8 wallets |
| Last liquidity withdrawn | Nov 22 05:16 UTC | Nov 22 02:01 UTC |

In each pool one address put in the liquidity and withdrew all of it, less than 18 hours after opening. It also sent tokens
to other addresses: 2,603 for the first token, 1,837 for the second. So neither the volume nor the number of holders
measured demand. The wallets outside the busy group lost about 0.30 ETH in total, about $510 at that day's price.

The chain does not show who controls the busy wallets, and we found no proof that they belong to the addresses that
withdrew the liquidity, or that one person is behind both tokens. A swap is counted for the wallet whose token balance it
changed; ten swaps of the first token could not be matched to a wallet.

- 0x1C4B: [liquidity in](https://robinhoodchain.blockscout.com/tx/0x689dbb9605f0d420706a7472e48d74ac30f9395676ea8574acaebb29ad34b41c), out in [three](https://robinhoodchain.blockscout.com/tx/0x787b54cd87557a58d99c73d2ead9ab00c05621951da112d5ab9d6b3ab82e9711) [separate](https://robinhoodchain.blockscout.com/tx/0xe696f667bb6952e85d2b9799ccec9ed46d926c7946aea34709f02caa3de93377) [transactions](https://robinhoodchain.blockscout.com/tx/0x304b933d507210f24f0c9aeb5221cf8ae4f9cd84765ebaa962ea95ff5bfb2cce)
- 0x318f: [liquidity in](https://robinhoodchain.blockscout.com/tx/0xc25b9a9b606e0d4270bf3bc9d98fed2aa094ecdb545fc9a87e92ce734eb033d7), out in [two](https://robinhoodchain.blockscout.com/tx/0x4b236ca052b78c33ebe8f5868bfbf7c383233f8348b264ccc4beb5177a11790d) [transactions](https://robinhoodchain.blockscout.com/tx/0x43d133ed7fbbe5e2f64043453e30d066d39155f5134924f7045f01a919a49905)
- To recheck: the `Swap` and `ModifyLiquidity` events of Uniswap's pool manager, 0x8366a39cc670b4001a1121b8f6a443a643e40951, blocks 119,843,944 to 120,404,585, for pools 0x2f657da5e1000a1deb0630489cd859540b36e1c376300b48d70c4fd02a743ec9 and 0x24d5a0b57dd892a52ffb1f7b785ee170d82cb147103dd45f1eb6401e96dce394

## 2026-11-20: Robinhood Chain, look-alike ANT tokens next to Robinhood's ANT

Robinhood added ANT (Anthropic, PBC Class A) to its Stock Token list on November 20. Its token is
[`0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373`](https://robinhoodchain.blockscout.com/address/0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373). Other contracts on Robinhood Chain use the same symbol, and none of
them is on Robinhood's list:

- [`0x36E93e3F85472F206FAf96a2c2313355f9be1e18`](https://robinhoodchain.blockscout.com/address/0x36E93e3F85472F206FAf96a2c2313355f9be1e18) "ANThropic", trading since September 13
- [`0xdc42765D1ed6b090461B93581948a25d95257074`](https://robinhoodchain.blockscout.com/address/0xdc42765D1ed6b090461B93581948a25d95257074) "Anthropic", since November 19
- [`0xfb8F505953E4d7E5d68b19f9Cb2d39566e4ED136`](https://robinhoodchain.blockscout.com/address/0xfb8F505953E4d7E5d68b19f9Cb2d39566e4ED136) "ANTHROPIC", since November 19
- [`0x1C4B5f6587EDC3dB65C6c39FEF7DfF6d072D647B`](https://robinhoodchain.blockscout.com/address/0x1C4B5f6587EDC3dB65C6c39FEF7DfF6d072D647B) "Anthropic", since November 21, about $912k of 24-hour volume on
  November 24
- [`0x318fDA96655534e825aCdC5046AC7aa39B6b3701`](https://robinhoodchain.blockscout.com/address/0x318fDA96655534e825aCdC5046AC7aa39B6b3701) "Anthropic", since November 21, about $644k of 24-hour volume on
  November 24

Names and symbols come from each contract's `name()` and `symbol()`. Trading dates and volumes come from
DexScreener. The weekly copy scan keeps finding new ones. The catalogue is in the source repository under
[`registry/data/known_impostors.json`](https://github.com/xplowdie/pegproof/blob/main/registry/data/known_impostors.json).

## 2026-11-04: Robinhood Chain, SOXX's 3-for-1 multiplier was live one trading day early, for three hours

The iShares Semiconductor ETF split 3-for-1. Its first split-adjusted session on Nasdaq was November 5. On Robinhood
Chain, the SOXX token ([`0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38`](https://robinhoodchain.blockscout.com/address/0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38)) had its multiplier set from 1.000451 to
3.001353 effective 14:30 UTC on November 4, then back to 1.000451 at 17:32 UTC. It was set to 3.001353 again,
effective 14:30 UTC on November 5. For those three hours on November 4, anything that read `uiMultiplier()` showed
three shares behind each token instead of one. Every change was sent by [`0x92905e8d0e2301ba143215b8d86d63ffd4188143`](https://robinhoodchain.blockscout.com/address/0x92905e8d0e2301ba143215b8d86d63ffd4188143).

- [Set to ×3, effective 11-04 14:30 UTC](https://robinhoodchain.blockscout.com/tx/0x9120b4256309caa0ba67b4496e53cd6c08ea4168450d952525f85c79c4d2620f),
  block 105,928,538
- [Set back, effective 11-04 17:32 UTC](https://robinhoodchain.blockscout.com/tx/0xf23eaafc8e312687c269c2f143303c0cf96ee5c3ae7eef45c3ce364eb80a232e),
  block 106,055,512
- [Set to ×3 again, effective 11-05 14:30 UTC](https://robinhoodchain.blockscout.com/tx/0x098f024e7aabc7674d5823108d3103bc61cdbaad8a25c0613d1ec273a8787b18),
  block 106,765,009
- The split: [the fund's announcement, as reported](https://etfshelf.com/etf-newswire/ishares-semiconductor-etf-soxx-announces-3-for-1-stock-split-4436)
