import { describe, it, expect } from 'vitest';
import { validateCorporateActions } from '../src/corporate-actions.js';

const primary = { url: 'https://www.ishares.com/us/products/239705/', publisher: 'iShares', kind: 'primary', read_on: '2026-11-10' };
const corroboration = { ...primary, url: 'https://example.com/news', publisher: 'News', kind: 'corroboration' };
const split = { id: 'soxx-split-2026-11', underlying: 'SOXX', kind: 'split', ratio_num: '3', ratio_den: '1', ex_date: '2026-11-05', exchange: 'NASDAQ', sources: [primary] };
const dividend = { id: 'pm-div-2026-q3', underlying: 'PM', kind: 'cash_dividend', declared: '2026-09-12', pay: '2026-10-26', sources: [primary] };
const distribution = { id: 'spy-dist-2026-10-30', underlying: 'SPY', kind: 'fund_distribution', ex_date: '2026-09-18', pay: '2026-10-30', sources: [primary] };
const TX = '0x' + 'ab'.repeat(32);
const review = { chain_id: 4663, tx_hash: TX, log_index: 3, outcome: 'action', action_id: 'soxx-split-2026-11', note: 'the split', reviewed_on: '2026-11-10', sources: [], confirmed_by: null };

const file = (over: Record<string, unknown> = {}) => ({ actions: [split, dividend], reviews: [review], ...over });

describe('validateCorporateActions', () => {
  it('accepts a well-formed file', () => {
    expect(validateCorporateActions(file()).actions).toHaveLength(2);
  });

  it('an action needs a primary source', () => {
    expect(() => validateCorporateActions(file({ actions: [{ ...split, sources: [corroboration] }] }))).toThrow(/primary/);
  });

  it('no_action_found needs two sources and who confirmed it', () => {
    const r = { ...review, outcome: 'no_action_found', action_id: null, sources: [primary] };
    expect(() => validateCorporateActions(file({ reviews: [{ ...r, confirmed_by: 'maintainer' }] }))).toThrow(/two sources/);
    expect(() => validateCorporateActions(file({ reviews: [{ ...r, sources: [primary, corroboration] }] }))).toThrow(/confirmed_by/);
    expect(validateCorporateActions(file({ reviews: [{ ...r, sources: [primary, corroboration], confirmed_by: 'maintainer' }] })).reviews).toHaveLength(1);
  });

  it('a review must name a known action', () => {
    expect(() => validateCorporateActions(file({ reviews: [{ ...review, action_id: 'nope' }] }))).toThrow(/nope/);
  });

  it('dates are ISO days; a split falls on a session; declared comes before pay', () => {
    expect(() => validateCorporateActions(file({ actions: [{ ...dividend, pay: '26/10/2026' }] }))).toThrow(/pay/);
    expect(() => validateCorporateActions(file({ actions: [{ ...split, ex_date: '2026-11-07' }] }))).toThrow(/session/);
    expect(() => validateCorporateActions(file({ actions: [{ ...dividend, declared: '2026-10-27' }] }))).toThrow(/declared/);
  });

  it("a window the trading calendar cannot compute fails here, not at render", () => {
    // Five sessions after 2027-12-28 run into 2028; the session before 2026-01-02 is in 2025.
    expect(() => validateCorporateActions(file({ actions: [{ ...dividend, pay: '2027-12-28' }], reviews: [] }))).toThrow(/pm-div-2026-q3.*trading calendar/);
    expect(() => validateCorporateActions(file({ actions: [{ ...split, ex_date: '2026-01-02' }], reviews: [] }))).toThrow(/soxx-split-2026-11.*trading calendar/);
    expect(validateCorporateActions(file({ actions: [{ ...dividend, pay: '2027-12-20' }], reviews: [] })).actions).toHaveLength(1);
  });

  it("a fund distribution has an ex-date and a pay date, no declaration; its ex-date is a session on or before pay", () => {
    const f = validateCorporateActions(file({ actions: [distribution], reviews: [] }));
    expect(f.actions[0]).toEqual(distribution);
    expect(() => validateCorporateActions(file({ actions: [{ ...distribution, ex_date: '2026-09-19' }], reviews: [] }))).toThrow(/session/);
    expect(() => validateCorporateActions(file({ actions: [{ ...distribution, ex_date: '2026-11-02' }], reviews: [] }))).toThrow(/ex_date must not be after pay/);
    expect(() => validateCorporateActions(file({ actions: [{ ...distribution, pay: undefined }], reviews: [] }))).toThrow(/pay/);
    // The session before 2026-01-02 is in 2025; five sessions after 2027-12-28 run into 2028.
    expect(() => validateCorporateActions(file({ actions: [{ ...distribution, ex_date: '2026-01-02' }], reviews: [] }))).toThrow(/spy-dist-2026-10-30.*trading calendar/);
    expect(() => validateCorporateActions(file({ actions: [{ ...distribution, pay: '2027-12-28' }], reviews: [] }))).toThrow(/spy-dist-2026-10-30.*trading calendar/);
    expect(() => validateCorporateActions(file({ actions: [{ ...distribution, kind: 'bonus' }], reviews: [] }))).toThrow(/fund_distribution/);
  });

  it('ids are unique and transactions are 66 lowercase characters', () => {
    expect(() => validateCorporateActions(file({ actions: [split, split] }))).toThrow(/duplicate/);
    expect(() => validateCorporateActions(file({ reviews: [{ ...review, tx_hash: TX.slice(0, 64) }] }))).toThrow(/tx_hash/);
  });

  it('notes carry no verdict words', () => {
    expect(() => validateCorporateActions(file({ reviews: [{ ...review, note: 'looks like a scam' }] }))).toThrow(/verdict/);
    expect(() => validateCorporateActions(file({ reviews: [{ ...review, note: 'the official split' }] }))).toThrow(/verdict/);
  });
});
