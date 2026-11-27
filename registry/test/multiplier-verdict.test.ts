import { describe, it, expect } from 'vitest';
import { effectiveChanges, multiplierVerdict, type MultiplierEvent } from '../src/multiplier-verdict.js';
import type { CorporateAction, CorporateActionsFile } from '../src/corporate-actions.js';
import { SOXX, SOXX_EVENTS } from './fixtures/soxx-events.js';

const NOW = 1_794_000_000; // 2026-11-09
const E18 = 10n ** 18n;
const OPEN_11_05 = Date.UTC(2026, 10, 5, 14, 30) / 1000;
const src = [{ url: 'https://example.com/notice', publisher: 'Sponsor', kind: 'primary' as const, read_on: '2026-11-10' }];
const split = (underlying: string, num: string, den: string, ex_date = '2026-11-05'): CorporateAction => ({
  id: `${underlying}-split`, underlying, kind: 'split', ratio_num: num, ratio_den: den, ex_date, exchange: 'NASDAQ', sources: src,
});
const dividend = (underlying: string, declared: string, pay: string): CorporateAction => ({
  id: `${underlying}-div-${pay}`, underlying, kind: 'cash_dividend', declared, pay, sources: src,
});
const fund = (underlying: string, ex_date: string, pay: string): CorporateAction => ({
  id: `${underlying}-dist-${pay}`, underlying, kind: 'fund_distribution', ex_date, pay, sources: src,
});
const file = (actions: CorporateAction[], reviews: CorporateActionsFile['reviews'] = []): CorporateActionsFile => ({ actions, reviews });

let n = 0;
function ev(over: Partial<MultiplierEvent>): MultiplierEvent {
  n++;
  return {
    chain_id: 4663, token: '0xaa', underlying: 'AAA', block: n, log_index: 0, block_time: OPEN_11_05 - 86_400,
    tx_hash: '0x' + n.toString(16).padStart(64, '0'), kind: 'scheduled', old: String(E18), new: String(2n * E18), effective_at: OPEN_11_05,
    ...over,
  };
}
const only = (events: MultiplierEvent[], f: CorporateActionsFile) => multiplierVerdict(events, f, NOW)[0];

describe('effectiveChanges', () => {
  it('folds SOXX into the three changes that took effect', () => {
    const changes = effectiveChanges(SOXX_EVENTS, NOW);
    expect(changes.map((c) => [c.effective_at, c.txs.map((t) => t.tx_hash.slice(0, 6))])).toEqual([
      [1793802600, ['0x9120']],
      [1793813520, ['0xf23e']],
      [1793889000, ['0x098f']],
    ]);
  });

  it('an instant update applies at its block time', () => {
    const e = ev({ kind: 'instant', block_time: 1_793_000_000, effective_at: 1_793_000_000 });
    expect(effectiveChanges([e], NOW)[0].effective_at).toBe(1_793_000_000);
  });
});

describe('multiplierVerdict', () => {
  it('SOXX: one red with two transactions, then one green', () => {
    const v = only(SOXX_EVENTS, file([split('SOXX', '3', '1')]));
    expect(v.token).toBe(SOXX);
    expect(v.state).toBe('red');
    expect(v.changes).toHaveLength(2);
    const [early, onTime] = v.changes;
    expect(early).toMatchObject({ state: 'red', reason: 'split_date_differs', reverted_at: 1793813520, effective_at: 1793802600 });
    expect(early.txs.map((t) => t.tx_hash.slice(0, 6))).toEqual(['0x9120', '0xf23e']);
    expect(onTime).toMatchObject({ state: 'green', reason: 'split', effective_at: 1793889000, action_id: 'SOXX-split' });
    expect(onTime.txs[0].tx_hash.slice(0, 6)).toBe('0x098f');
  });

  it('a split 20 minutes after the open is red; 10 minutes after is green', () => {
    expect(only([ev({ effective_at: OPEN_11_05 + 1200 })], file([split('AAA', '2', '1')])).changes[0]).toMatchObject({ state: 'red', reason: 'split_date_differs' });
    expect(only([ev({ effective_at: OPEN_11_05 + 600 })], file([split('AAA', '2', '1')])).changes[0]).toMatchObject({ state: 'green', reason: 'split' });
  });

  it('a 2:1 change on a 3:1 split is red', () => {
    expect(only([ev({})], file([split('AAA', '3', '1')])).changes[0]).toMatchObject({ state: 'red', reason: 'split_ratio_differs' });
  });

  it('a reverse split is matched the other way round', () => {
    const v = only([ev({ old: String(10n * E18), new: String(E18) })], file([split('AAA', '1', '10')]));
    expect(v.changes[0]).toMatchObject({ state: 'green', reason: 'split' });
  });

  it('a dividend change from its declaration to the fifth US session after pay is green; before or after that it is open', () => {
    const small = { old: String(E18), new: '1000450838210425960' };
    const at = (iso: string) => ev({ ...small, effective_at: Date.parse(iso) / 1000, block_time: Date.parse(iso) / 1000 - 600 });
    const DEC_10 = Date.UTC(2026, 11, 10) / 1000;
    const verdict = (iso: string, f: CorporateActionsFile) => multiplierVerdict([at(iso)], f, DEC_10)[0]!.changes[0];
    const sept = file([dividend('AAA', '2026-09-01', '2026-09-15')]);
    // 00:10 UTC on 09-16 is still 09-15 in New York.
    expect(verdict('2026-09-16T00:10:00Z', sept)).toMatchObject({ state: 'green', reason: 'dividend_window' });
    // The session after payment, when Robinhood applies most dividends (15:10 UTC).
    expect(verdict('2026-09-16T15:10:00Z', sept)).toMatchObject({ state: 'green', reason: 'dividend_window' });
    expect(verdict('2026-08-31T15:10:00Z', sept)).toMatchObject({ state: 'open', reason: 'no_entry_yet' });
    // Paid Friday 11-20: the sessions after are 11-23, 11-24, 11-25, 11-27 (11-26 is Thanksgiving), 11-30.
    const nov = file([dividend('AAA', '2026-11-02', '2026-11-20')]);
    expect(verdict('2026-11-30T15:10:00Z', nov)).toMatchObject({ state: 'green', reason: 'dividend_window' });
    expect(verdict('2026-12-01T15:10:00Z', nov)).toMatchObject({ state: 'open', reason: 'no_entry_yet' });
  });

  it("a fund distribution's change from the session before its ex-date to the fifth US session after pay is green; before or after that it is open", () => {
    const small = { old: String(E18), new: '1001717000000000000' };
    const at = (iso: string) => ev({ ...small, effective_at: Date.parse(iso) / 1000, block_time: Date.parse(iso) / 1000 - 600 });
    const DEC_10 = Date.UTC(2026, 11, 10) / 1000;
    const verdict = (iso: string, f: CorporateActionsFile) => multiplierVerdict([at(iso)], f, DEC_10)[0]!.changes[0];
    // Ex-date Friday 09-18, paid Friday 10-30: the session before the ex-date is 09-17.
    const q3 = file([fund('AAA', '2026-09-18', '2026-10-30')]);
    // 00:10 UTC on 09-18 is still 09-17 in New York, the evening before the ex-date.
    expect(verdict('2026-09-18T00:10:00Z', q3)).toMatchObject({ state: 'green', reason: 'dividend_window', action_id: 'AAA-dist-2026-10-30' });
    expect(verdict('2026-09-17T00:10:00Z', q3)).toMatchObject({ state: 'open', reason: 'no_entry_yet' });
    // A weekend day inside the window counts: the rule compares New York days, not sessions.
    expect(verdict('2026-09-20T16:00:00Z', q3)).toMatchObject({ state: 'green', reason: 'dividend_window' });
    // The five sessions after 10-30 are 11-02 .. 11-06.
    expect(verdict('2026-11-06T15:10:00Z', q3)).toMatchObject({ state: 'green', reason: 'dividend_window' });
    expect(verdict('2026-11-09T15:10:00Z', q3)).toMatchObject({ state: 'open', reason: 'no_entry_yet' });
    // Ex-date Monday 11-02: the session before is Friday 10-30, so Sunday 11-01 (01:10 UTC 11-02) is inside.
    const nov = file([fund('AAA', '2026-11-02', '2026-11-05')]);
    expect(verdict('2026-11-02T01:10:00Z', nov)).toMatchObject({ state: 'green', reason: 'dividend_window' });
    expect(verdict('2026-10-29T20:00:00Z', nov)).toMatchObject({ state: 'open', reason: 'no_entry_yet' });
  });

  it('a change with no entry is open, never red', () => {
    const v = only([ev({})], file([]));
    expect(v.changes[0]).toMatchObject({ state: 'open', reason: 'no_entry_yet' });
    expect(v.state).toBe('open');
  });

  it('reviews decide by transaction', () => {
    const e = ev({});
    const review = (outcome: 'no_action_found' | 'not_a_change') => ({
      chain_id: 4663, tx_hash: e.tx_hash, log_index: e.log_index, outcome, action_id: null, note: 'n', reviewed_on: '2026-11-10', sources: src, confirmed_by: 'maintainer',
    });
    expect(only([e], file([], [review('no_action_found')])).changes[0]).toMatchObject({ state: 'red', reason: 'no_action_found' });
    const dropped = only([e], file([], [review('not_a_change')]));
    expect(dropped.changes).toEqual([]);
    expect(dropped.state).toBe('green');
  });

  it('a change scheduled in the future is pending and does not color the token', () => {
    const v = only([ev({ effective_at: NOW + 3600, block_time: NOW - 60 })], file([]));
    expect(v.changes[0]).toMatchObject({ state: 'pending', reason: 'scheduled' });
    expect(v.state).toBe('green');
  });

  it('a cancel removes the pending change', () => {
    const scheduled = ev({ effective_at: NOW + 3600, block_time: NOW - 60 });
    const cancel = ev({ kind: 'cancelled', old: null, new: scheduled.new, effective_at: scheduled.effective_at, block_time: NOW - 30 });
    expect(only([scheduled, cancel], file([])).changes).toEqual([]);
  });

  it('a token whose only event changes nothing is green', () => {
    const v = only([ev({ new: String(E18) })], file([]));
    expect(v).toMatchObject({ state: 'green', changes: [] });
  });

  it('a token is red if any change is red, else open if any is open', () => {
    const green = ev({ effective_at: OPEN_11_05 });
    const open = ev({ old: String(2n * E18), new: String(2n * E18 + 1000n), block_time: OPEN_11_05 + 3600, effective_at: OPEN_11_05 + 86_400 });
    expect(only([green, open], file([split('AAA', '2', '1')])).state).toBe('open');
    const late = ev({ old: String(2n * E18 + 1000n), new: String(4n * E18), block_time: OPEN_11_05 + 90_000, effective_at: OPEN_11_05 + 90_000 + 600 });
    expect(only([green, open, late], file([split('AAA', '2', '1')])).state).toBe('red');
  });
});
