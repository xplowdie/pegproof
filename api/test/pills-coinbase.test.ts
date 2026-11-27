import { describe, it, expect } from 'vitest';
import { coinbaseLookupMatches, coinbasePills, placeholderPills } from '../src/pills/coinbase.js';
import { MULTIPLIER_BASIS } from '../src/pills/multiplier.js';
import { renderPillStrip } from '../src/render/pills.js';
import { pillLabel } from '../src/pills.js';
import type { B20View } from '../src/b20-read.js';
import type { B20PublicToken } from '../../b20/src/core/public-summary.js';
import type { CorporateActionsFile } from '../../registry/src/corporate-actions.js';
import { PILL_NAMES } from '../src/pill-types.js';

const NOW = new Date('2026-11-10T12:00:00.000Z');
const TSLAC = '0xb2000000000000000000001e800a7f5189430cd0';
const PMC = '0xb2000000000000000000009f21a2dd2a9fa86d50';
const AAPLC = '0xb200000000000000000000c2e324d24d7eecd1fb';
const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const PM_SOURCE = 'https://example.org/fixture/pm-dividend';

// PMc's change of 2026-10-26: x1.5588, in Philip Morris' dividend window (declared 09-12, paid 10-26).
const PMC_CHANGE_TIME = Date.parse('2026-10-26T14:00:00Z') / 1000;
const FILE: CorporateActionsFile = {
  actions: [
    { id: 'pm-div-2026-q3', underlying: 'PM', kind: 'cash_dividend', declared: '2026-09-12', pay: '2026-10-26', sources: [{ url: PM_SOURCE, publisher: 'Philip Morris International', kind: 'primary', read_on: '2026-11-10' }] },
  ],
  reviews: [],
};

const token = (address: string, symbol: string, over: Partial<B20PublicToken> = {}): B20PublicToken => ({
  address,
  symbol,
  name: `${symbol} name`,
  decimals: 18,
  isin: null,
  aave: false,
  first_mint_date: '2026-10-01',
  listed_multiplier: '1',
  total_supply: '1000',
  checks_as_of_block: 38_000_000,
  supply: { status: 'match', diff: '0', at_block: 38_000_000 },
  mint_path: { mints: 3, with_created: 3, without_created: [] },
  minters: [],
  allowance: { callers: [], history: [] },
  multiplier: { current: '1000000000000000000', pending: null, updates: [] },
  admin_events: 0,
  ...over,
});

const view = (tokens: B20PublicToken[], cursorTime = '2026-11-10T11:50:00.000Z'): B20View => ({
  summary: { version: 1, built_at: '2026-11-10T11:50:00.000Z', list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: tokens.length }, tokens, off_list_takes: [], takes: [] },
  lastBlock: 38_000_100,
  cursorTime,
});

describe('coinbasePills', () => {
  it('off (no view): five grey placeholders and no Coinbase address in what renders', () => {
    const { issuer, tokens } = coinbasePills(null, FILE, false, NOW);
    expect(PILL_NAMES.map((n) => issuer[n].state)).toEqual(['grey', 'grey', 'grey', 'grey', 'grey']);
    expect(tokens.size).toBe(0);
    expect(renderPillStrip(issuer, 8453)).not.toMatch(/0xb2/);
  });

  it('a view without a summary is grey too', () => {
    expect(coinbasePills({ summary: null, lastBlock: 1, cursorTime: null }, FILE, true, NOW).issuer.supply.state).toBe('grey');
  });

  it('Supply and Minters per token; a token without complete checks is not checked', () => {
    const v = view([
      token(TSLAC, 'TSLAc'),
      token(AAPLC, 'AAPLc', { supply: { status: 'mismatch', diff: '7', at_block: 38_000_000 }, mint_path: { mints: 2, with_created: 1, without_created: [{ tx_hash: tx(9), to: '0x01', amount: '5', block: 37_000_000 }] } }),
      token(PMC, 'PMc', { checks_as_of_block: null, supply: null, mint_path: null, multiplier: null }),
    ]);
    const { issuer, tokens } = coinbasePills(v, FILE, false, NOW);
    expect(tokens.get(TSLAC)!.supply.state).toBe('green');
    expect(tokens.get(AAPLC)!.supply.items[0]!.text).toContain('by 7 (raw units)');
    expect(tokens.get(AAPLC)!.minters.items[0]).toMatchObject({ state: 'red', txs: [tx(9)] });
    expect(tokens.get(PMC)!.supply.state).toBe('grey');
    expect(pillLabel(issuer.supply)).toBe('Supply, 1, 2 of 3 checked');
    expect(issuer.minters.basis).toBe("the supply manager's Created event in the same transaction as each mint");
    expect(issuer.supply.asOf).toEqual({ kind: 'cursor', block: 38_000_100, time: '2026-11-10T11:50:00.000Z' });
  });

  it("Multiplier on: PMc's +55.88% in Philip Morris' dividend window is green; an update without its block time leaves that token unchecked", () => {
    const pmUpdate = { block: 37_500_000, tx_hash: tx(1), kind: 'instant' as const, old: '1000000000000000000', new: '1558800000000000000', effective_at: PMC_CHANGE_TIME, announcement: null, log_index: 3, block_time: PMC_CHANGE_TIME };
    const v = view([
      token(PMC, 'PMc', { multiplier: { current: '1558800000000000000', pending: null, updates: [pmUpdate] } }),
      token(TSLAC, 'TSLAc', { multiplier: { current: '1', pending: null, updates: [{ ...pmUpdate, block_time: null, log_index: null }] } }),
    ]);
    const { issuer, tokens } = coinbasePills(v, FILE, true, NOW);
    expect(tokens.get(PMC)!.multiplier.state).toBe('green');
    expect(tokens.get(TSLAC)!.multiplier.state).toBe('grey');
    expect(pillLabel(issuer.multiplier)).toBe('Multiplier, 1 of 2 checked');
    expect(issuer.multiplier.basis).toBe(MULTIPLIER_BASIS);
  });

  it('a rule that cannot be applied greys that token with words, never a 500', () => {
    const pmUpdate = { block: 37_500_000, tx_hash: tx(1), kind: 'instant' as const, old: '1000000000000000000', new: '1558800000000000000', effective_at: PMC_CHANGE_TIME, announcement: null, log_index: 3, block_time: PMC_CHANGE_TIME };
    const v = view([token(PMC, 'PMc', { multiplier: { current: '1558800000000000000', pending: null, updates: [pmUpdate] } })]);
    const beyond: CorporateActionsFile = { actions: [{ ...FILE.actions[0]!, declared: '2026-01-05', pay: '2027-12-28' } as CorporateActionsFile['actions'][number]], reviews: [] };
    const { tokens } = coinbasePills(v, beyond, true, NOW);
    expect(tokens.get(PMC)!.multiplier).toMatchObject({ state: 'grey', note: 'the Multiplier rule could not be applied' });
  });

  it('Multiplier off: grey; Token list and Issuer actions grey at launch', () => {
    const { issuer } = coinbasePills(view([token(TSLAC, 'TSLAc')]), FILE, false, NOW);
    expect([issuer.multiplier.state, issuer.token_list.state, issuer.issuer_actions.state]).toEqual(['grey', 'grey', 'grey']);
  });

  it('a monitor more than an hour behind says so in words', () => {
    const { issuer } = coinbasePills(view([token(TSLAC, 'TSLAc')], '2026-11-10T10:00:00.000Z'), FILE, false, NOW);
    expect(issuer.supply.note).toBe('monitor behind since 2026-11-10 10:00 UTC');
  });
});

describe('placeholderPills', () => {
  it('all five grey, dated by the facts', () => {
    const p = placeholderPills('ondo', '2026-11-09');
    expect(PILL_NAMES.map((n) => [p[n].state, p[n].asOf])).toEqual(PILL_NAMES.map(() => ['grey', { kind: 'facts', day: '2026-11-09' }]));
  });
});

describe('coinbaseLookupMatches', () => {
  it("off: none; on: the address's token on Base, on Coinbase's published list", () => {
    expect(coinbaseLookupMatches(null, TSLAC)).toEqual([]);
    const m = coinbaseLookupMatches(view([token(TSLAC, 'TSLAc')]), TSLAC.toUpperCase().replace('0X', '0x'));
    expect(m).toEqual([
      {
        issuer: 'coinbase',
        issuer_name: 'Coinbase',
        chain_id: 8453,
        symbol: 'TSLAc',
        name: 'TSLAc name',
        status: 'issuer_list',
        basis: 'published-list',
        list: { source: 'https://api.coinbase.com/v1/tokenized-stocks', as_of: '2026-11-10' },
        underlying: 'TSLA',
        page: null,
      },
    ]);
    expect(coinbaseLookupMatches(view([token(TSLAC, 'TSLAc')]), AAPLC)).toEqual([]);
  });
});
