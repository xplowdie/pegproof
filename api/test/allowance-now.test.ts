import { describe, it, expect } from 'vitest';
import { allowanceAcross, allowanceSentence } from '../src/render/allowance-now.js';
import type { B20AllowanceNow, B20PublicToken } from '../../b20/src/core/public-summary.js';

// How much can be minted now, next to the most minted in a day.
const C1 = '0x06fb2c28169d9f82d32339bc652b66558fababa8';
const C2 = '0x80ddf07b2f63c7ec19a1b6a27a8e1ede1f32d1f8';
const BLOCK_TIME = Date.UTC(2026, 10, 28, 13, 40) / 1000;
const READ = '(read at Base block 63,412,000, 2026-11-28 13:40 UTC)';
const CLOSE = 'Up to twice the allowance can be minted within one 24-hour window; the admin can refill it at once';

const now = (caller: string, available: string, max: string): B20AllowanceNow => ({ caller, available, max, block: 63_412_000, block_time: BLOCK_TIME });
const caller = (c: string, amount: string, observed: string) => ({
  caller: c, amount, interval_s: 86400, max_per_window: String(2n * BigInt(amount)), configured_block: 1, configured_tx: '0x', removed: false, observed_max_window: observed, created_count: 1,
});
const token = (over: Partial<B20PublicToken> = {}): B20PublicToken =>
  ({
    address: '0xb2000000000000000000002d0ba3164cc74f58b7', symbol: 'GOOGLc', name: 'Alphabet Inc.', decimals: 8, isin: null, aave: true, first_mint_date: null, listed_multiplier: null,
    total_supply: null, checks_as_of_block: 63_400_000, supply: null, mint_path: null, minters: [],
    allowance: { callers: [caller(C1, '1570000000000', '459821340114')], history: [] },
    allowance_now: [now(C1, '1570000000000', '1570000000000')],
    multiplier: null, admin_events: 0, ...over,
  }) as B20PublicToken;

describe('allowanceSentence', () => {
  it('one minter at its full allowance', () => {
    expect(allowanceSentence(token())).toBe(`15,700 GOOGLc per 24 hours, all of it available now ${READ}. The most minted in any 24 hours so far: 4,598.21 (29%). ${CLOSE}`);
  });

  it('less than the full allowance available', () => {
    expect(allowanceSentence(token({ allowance_now: [now(C1, '910000000000', '1570000000000')] }))).toBe(
      `15,700 GOOGLc per 24 hours; 9,100 of it available now ${READ}. The most minted in any 24 hours so far: 4,598.21 (29%). ${CLOSE}`
    );
  });

  it('two active minters: one sentence each, naming it, then the closing sentence once', () => {
    const t = token({ allowance_now: [now(C1, '1570000000000', '1570000000000'), now(C2, '900000000000', '1820000000000')] });
    expect(allowanceSentence(t)).toBe(
      `Minter 0x06fb…aba8: 15,700 GOOGLc per 24 hours, all of it available now ${READ}. The most minted in any 24 hours so far: 4,598.21 (29%). ` +
        `Minter 0x80dd…d1f8: 18,200 GOOGLc per 24 hours; 9,000 of it available now ${READ}. ${CLOSE}`
    );
  });

  it('no observed figure (no allowance check, or an unknown caller with amount 0): the "most minted" sentence is left out', () => {
    expect(allowanceSentence(token({ allowance: null }))).toBe(`15,700 GOOGLc per 24 hours, all of it available now ${READ}. ${CLOSE}`);
    const unknownOnly = token({ allowance: { callers: [caller('unknown', '0', '5')], history: [] } });
    expect(allowanceSentence(unknownOnly)).toBe(`15,700 GOOGLc per 24 hours, all of it available now ${READ}. ${CLOSE}`);
  });

  it('a summary built before the field existed, or no read yet: "not read yet"', () => {
    const old = token();
    delete (old as Partial<B20PublicToken>).allowance_now;
    expect(allowanceSentence(old)).toBe('not read yet');
    expect(allowanceSentence(token({ allowance_now: null }))).toBe('not read yet');
    expect(allowanceSentence(token({ allowance_now: [] }))).toBe('not read yet');
  });
});

describe('allowanceAcross', () => {
  const partial = token({ symbol: 'AAPLc', allowance_now: [now(C1, '100', '1550000000000')], allowance: { callers: [caller(C1, '1550000000000', '155000000000')], history: [] } });
  const two = token({ symbol: 'NOKc', allowance_now: [now(C1, '5', '5'), now(C2, '7', '7')], allowance: null });
  const unread = token({ symbol: 'MSFTc', allowance_now: null });

  it('counts the tokens read, those whose every minter is full, and names the largest share ever minted in a day', () => {
    expect(allowanceAcross([token(), partial, two, unread])).toBe(
      'Across the 3 tokens, 2 have their full allowance available now; the most minted in any 24 hours so far is 29% of the allowance (GOOGLc).'
    );
  });

  it('one token, one full: singular; no observed figure: the sentence ends after "now"', () => {
    expect(allowanceAcross([token({ allowance: null })])).toBe('Across the 1 token, 1 has its full allowance available now.');
    expect(allowanceAcross([partial])).toBe('Across the 1 token, 0 have their full allowance available now; the most minted in any 24 hours so far is 10% of the allowance (AAPLc).');
  });

  it('no token read yet, or a summary built before the field existed: no sentence', () => {
    const old = token();
    delete (old as Partial<B20PublicToken>).allowance_now;
    expect(allowanceAcross([unread, old])).toBeNull();
  });
});
