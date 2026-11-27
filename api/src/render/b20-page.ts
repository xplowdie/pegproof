/**
 * `/b20`: what pegproof checks on Coinbase's stock tokens on Base. Static: no D1 read. The page
 * describes the checks only; results are published with the first report, so nothing here states
 * an outcome.
 */
import { renderLayout } from './layout.js';
import { PILL_LEGEND_HTML, renderPillStrip } from './pills.js';
import type { PillName } from '../pill-types.js';
import type { Pill } from '../pills.js';
import { renderMarkdown } from './markdown.js';

export interface B20Token {
  symbol: string;
  company: string;
  /** Lowercase hex, as Base reports it. */
  address: string;
}

/** The tokens Aave assesses as collateral on Base. */
export const B20_AAVE_TOKENS: readonly B20Token[] = [
  { symbol: 'AAPLc', company: 'Apple Inc.', address: '0xb200000000000000000000c2e324d24d7eecd1fb' },
  { symbol: 'AMZNc', company: 'Amazon.com Inc.', address: '0xb200000000000000000000d9192b6b456483c2e8' },
  { symbol: 'GOOGLc', company: 'Alphabet Inc.', address: '0xb2000000000000000000002d0ba3164cc74f58b7' },
  { symbol: 'METAc', company: 'Meta Platforms Inc.', address: '0xb2000000000000000000008bc8786b856e61707c' },
  { symbol: 'MSFTc', company: 'Microsoft Corporation', address: '0xb200000000000000000000ab99cfa739e253872b' },
  { symbol: 'NVDAc', company: 'NVIDIA Corporation', address: '0xb20000000000000000000078ee7ce2fe4908108c' },
  { symbol: 'SPCXc', company: 'Space Exploration Technologies Corp.', address: '0xb2000000000000000000007b9fcbd005511acbd5' },
  { symbol: 'TSLAc', company: 'Tesla Inc.', address: '0xb2000000000000000000001e800a7f5189430cd0' },
];

const short = (a: string): string => `${a.slice(0, 6)}…${a.slice(-4)}`;

const TOKEN_ROWS = B20_AAVE_TOKENS.map(
  (t) => `| ${t.symbol} | ${t.company} | [${short(t.address)}](https://basescan.org/address/${t.address}) |`
).join('\n');

export const B20_MD = `# Coinbase stock tokens on Base

Coinbase issues tokenized stocks on Base under the B20 standard. pegproof reads every one of them from public chain data every 10 minutes, with the full history since the first token was created. The list of tokens follows the list Coinbase publishes, read once a day.

## What is checked

- **Supply against history.** Whether each token's total supply equals everything minted minus everything burned since its first mint.
- **How tokens are minted.** Whether every mint went through Coinbase's token supply manager, which records an order with it. Any mint without one is listed.
- **Mint allowance.** How much each minter may create per 24 hours, and the most it has created in any 24-hour window. The allowance refills continuously, so up to twice the configured amount can be created within one 24-hour window.
- **Roles.** Who can mint, burn, pause or change the multiplier on each token, and every grant and removal of those rights.
- **Multiplier changes.** The multiplier is the number of shares one token stands for; it moves on dividends and splits. Each change is compared with Coinbase's own announcement and corporate-action record.
- **Administrative actions.** Changes to the transfer blocklist, the list of addresses allowed to redeem, and other issuer settings.

## The tokens Aave assesses as collateral

| Token | Company | Contract on Base |
|---|---|---|
${TOKEN_ROWS}

## What this does not cover

- The shares behind the tokens are held off-chain by the issuer's custodian. pegproof sees issuance on Base, not the custody account.
- Prices.
- Redemption terms and timing, which are not recorded on-chain.

## Results

The first report, with the results for each token and a script anyone can run to check them again, comes out in early December 2026. Until then this page describes the checks only.

pegproof's checks of Robinhood's stock tokens on Robinhood Chain are on [Robinhood's page](/robinhood), the comparison of the five issuers is on the [home page](/), and the [methodology](/methodology) explains the checks.
`;

const BODY = renderMarkdown(B20_MD);

/** The page /coinbase serves while B20_PUBLIC is off; `pills` (all grey) sit above the text. */
export function renderB20Page(pills?: Record<PillName, Pill>, intro = ''): string {
  const strip = pills ? `<section aria-label="Checks">${renderPillStrip(pills, 8453)}${PILL_LEGEND_HTML}</section>` : '';
  // The answers block carries the page's h1; the text's own title steps down a level.
  const body = intro ? BODY.replace(/<h1\b/, '<h2').replace('</h1>', '</h2>') : BODY;
  return renderLayout('pegproof — Coinbase stock tokens on Base', intro + strip + body, { reading: true });
}
