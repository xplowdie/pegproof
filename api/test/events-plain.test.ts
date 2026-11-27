import { describe, it, expect } from 'vitest';
import { changeItem } from '../src/pills/multiplier.js';
import { lookAlikesPlain, plainOfItem } from '../src/events.js';
import type { ChangeVerdict } from '../../registry/src/multiplier-verdict.js';

// One plain sentence per event for the home page (spec 2026-11-26-home-first-screen); /events keeps
// the technical text with its transactions.

const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;
const ts = (iso: string) => Date.parse(iso) / 1000;
const E18 = 10n ** 18n;
const change = (over: Partial<ChangeVerdict>): ChangeVerdict => ({
  token: '0x' + '5'.repeat(40), underlying: 'SOXX', from: E18.toString(), to: (3n * E18).toString(), effective_at: ts('2026-11-04T14:30:00Z'),
  txs: [{ tx_hash: '0x' + '9'.repeat(64), log_index: 1, block_time: ts('2026-11-04T14:30:00Z') }], state: 'red', reason: 'split_date_differs', action_id: null, reverted_at: null, ...over,
});

describe('plain event sentences', () => {
  it('a multiplier set outside the split window, then set back', () => {
    const item = changeItem(change({ reverted_at: ts('2026-11-04T17:32:00Z') }), 'SOXX')!;
    expect(item.plain).toBe("set SOXX's multiplier to ×3 on 2026-11-04, outside the split's dates, then set it back");
    expect(plainOfItem('robinhood', item)).toBe("Robinhood set SOXX's multiplier to ×3 on 2026-11-04, outside the split's dates, then set it back");
  });

  it('an open multiplier change not matched yet', () => {
    const item = changeItem(change({ underlying: 'CAKE', to: ((E18 * 1001716n) / 1000000n).toString(), effective_at: ts('2026-11-24T08:00:00Z'), state: 'open', reason: 'no_entry_yet' }), 'CAKEc')!;
    expect(plainOfItem('coinbase', item)).toBe("Coinbase changed CAKEc's multiplier (×1.001716) on 2026-11-24; not matched to a dividend or split yet");
  });

  it('an item with no plain sentence of its own: the issuer, then its text', () => {
    const item = { token: null, symbol: null, state: 'open' as const, text: 'list copy is 3 days old', txs: [], since: null, actions: [], source: null };
    expect(plainOfItem('coinbase', item)).toBe('Coinbase: list copy is 3 days old');
  });

  it('look-alikes first seen on one day', () => {
    expect(lookAlikesPlain(['GME', 'MSFT', 'NFLX'])).toBe('3 new tokens copying GME, MSFT and NFLX on Robinhood Chain');
    expect(lookAlikesPlain(['ANT', 'ANT'])).toBe('2 new tokens copying ANT on Robinhood Chain');
    expect(lookAlikesPlain(['SPCX'])).toBe('1 new token copying SPCX on Robinhood Chain');
  });

  it('no plain sentence uses a verdict word', () => {
    for (const s of [plainOfItem('robinhood', changeItem(change({}), 'SOXX')!), lookAlikesPlain(['GME'])]) expect(s).not.toMatch(VERDICT);
  });
});

describe('the record of use in plain words', () => {
  it('a sentence that starts with a word reads after the name; a role name stays as it is', async () => {
    const { recordPlain } = await import('../src/events.js');
    expect(recordPlain('Paused every token')).toBe('Robinhood paused every token');
    expect(recordPlain('MINTER_ROLE granted to 0xab')).toBe('Robinhood: MINTER_ROLE granted to 0xab');
  });
});
