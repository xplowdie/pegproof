import { describe, it, expect } from 'vitest';
import { changeItem, MONITOR_BEHIND_MS, MULTIPLIER_BASIS, multiplierFactor, robinhoodMultiplierVerdicts } from '../src/pills/multiplier.js';
import { DIVIDEND_SESSIONS_AFTER_PAY } from '../../registry/src/multiplier-verdict.js';
import type { MultiplierRead } from '../src/mult-read.js';
import { SOXX, SOXX_EVENTS } from '../../registry/test/fixtures/soxx-events.js';

const NOW = new Date('2026-11-09T20:00:00.000Z');
const ISHARES_497 = 'https://www.sec.gov/Archives/edgar/data/0001100663/000119312526361162/d133118d497.htm';
const read = (over: Partial<MultiplierRead> = {}): MultiplierRead => ({
  events: SOXX_EVENTS,
  lastBlock: 110_000_000,
  cursorTime: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
  ...over,
});

describe('robinhoodMultiplierVerdicts', () => {
  it('switched off: null', () => {
    expect(robinhoodMultiplierVerdicts(null, NOW)).toBeNull();
  });

  it('SOXX: red with its two transactions, then the on-time change green', () => {
    const m = robinhoodMultiplierVerdicts(read(), NOW)!;
    expect(m.note).toBeNull();
    expect(m.asOf).toEqual({ kind: 'cursor', block: 110_000_000, time: read().cursorTime });
    const soxx = m.verdicts!.find((v) => v.token === SOXX)!;
    expect(soxx.state).toBe('red');
    expect(soxx.changes.map((c) => [c.state, c.txs.length])).toEqual([
      ['red', 2],
      ['green', 1],
    ]);
  });

  it('a reader more than an hour behind colours nothing and says since when', () => {
    const cursorTime = new Date(NOW.getTime() - MONITOR_BEHIND_MS - 60_000).toISOString();
    const m = robinhoodMultiplierVerdicts(read({ cursorTime }), NOW)!;
    expect(m.verdicts).toBeNull();
    expect(m.note).toBe('reader behind since 2026-11-09 18:59 UTC');
  });

  it('a rule that cannot be applied greys the pill with words, never a 500', () => {
    // Bypasses the validator on purpose: five sessions after 2027-12-28 are outside the calendar.
    const file = { actions: [{ id: 'soxx-div', underlying: 'SOXX', kind: 'cash_dividend' as const, declared: '2026-01-05', pay: '2027-12-28', sources: [] }], reviews: [] };
    const m = robinhoodMultiplierVerdicts(read(), NOW, file)!;
    expect(m.verdicts).toBeNull();
    expect(m.note).toBe('the Multiplier rule could not be applied');
  });

  it('a failed or capped read colours nothing', () => {
    expect(robinhoodMultiplierVerdicts(read({ events: null }), NOW)).toMatchObject({ verdicts: null, note: 'multiplier reader not available' });
  });
});

describe('changeItem', () => {
  it("SOXX's red change: the factor, the day, the reason, the revert, both txs and the split's source", () => {
    const red = robinhoodMultiplierVerdicts(read(), NOW)!.verdicts![0]!.changes[0]!;
    const item = changeItem(red, 'SOXX')!;
    expect(item).toMatchObject({ token: SOXX, symbol: 'SOXX', state: 'red', source: ISHARES_497, since: null });
    expect(item.text).toBe("multiplier ×3 on 2026-11-04: outside the split's window, reverted on 2026-11-04");
    expect(item.txs).toHaveLength(2);
  });

  it('green and pending changes are not items', () => {
    const green = robinhoodMultiplierVerdicts(read(), NOW)!.verdicts![0]!.changes[1]!;
    expect(changeItem(green, 'SOXX')).toBeNull();
  });
});

describe('multiplierFactor', () => {
  it('the change as a factor of the value before it', () => {
    expect(multiplierFactor('1000000000000000000', '3000000000000000000')).toBe('×3');
    expect(multiplierFactor('1000000000000000000', '1000566000000000000')).toBe('×1.000566');
    expect(multiplierFactor(null, '1000000000000000000')).toBe('set to 1000000000000000000');
  });

  it("the basis states the three windows; 'fifth' is the engine's DIVIDEND_SESSIONS_AFTER_PAY", () => {
    expect(DIVIDEND_SESSIONS_AFTER_PAY).toBe(5);
    expect(MULTIPLIER_BASIS).toBe(
      "corporate actions from company filings, fund sponsors' notices and exchange notices: a split takes effect at the start of the first split-adjusted US session, a dividend between its declaration and the fifth US trading session after it is paid, a fund distribution between the US trading session before its ex-date and the fifth US trading session after it is paid (their size is not checked)"
    );
  });
});
