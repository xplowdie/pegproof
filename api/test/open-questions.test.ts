import { describe, it, expect } from 'vitest';
import { validateOpenQuestions } from '../src/open-questions.js';
import { OPEN_QUESTIONS } from '../src/curated.gen.js';

const TX = '0x' + 'ab'.repeat(32);
const SGOV = '0x92fd66527192e3e61d4ddd13322aa222de86f9b5';
const q = {
  id: 'rh-minters-x',
  issuer: 'robinhood',
  pill: 'minters',
  state: 'open',
  tokens: [SGOV],
  txs: [TX],
  title: 'A title',
  detail: 'A detail.',
  since: '2026-11-06',
  actions: [{ date: '2026-11-06', what: 'Read the contracts' }],
};

describe('validateOpenQuestions', () => {
  it('accepts a well-formed list', () => {
    expect(validateOpenQuestions([q])).toHaveLength(1);
  });
  it('refuses a 64-character transaction', () => {
    expect(() => validateOpenQuestions([{ ...q, txs: [TX.slice(0, 64)] }])).toThrow(/tx/);
  });
  it('an open question says what pegproof did', () => {
    expect(() => validateOpenQuestions([{ ...q, actions: [] }])).toThrow(/actions/);
  });
  it('dates are ISO days; ids are unique', () => {
    expect(() => validateOpenQuestions([{ ...q, since: '6 Nov' }])).toThrow(/since/);
    expect(() => validateOpenQuestions([q, q])).toThrow(/duplicate/);
  });
  it('no verdict words, and no "official" outside a status value', () => {
    expect(() => validateOpenQuestions([{ ...q, detail: 'looks suspicious' }])).toThrow(/verdict/);
    expect(() => validateOpenQuestions([{ ...q, title: 'Not on the official list' }])).toThrow(/verdict/);
    expect(() => validateOpenQuestions([{ ...q, actions: [{ date: '2026-11-06', what: 'flagged a scam' }] }])).toThrow(/verdict/);
  });
  it('a pill is one of the five, or null for the issuer row', () => {
    expect(() => validateOpenQuestions([{ ...q, pill: 'reserves' }])).toThrow(/pill/);
    expect(validateOpenQuestions([{ ...q, pill: null, tokens: [], txs: [] }])).toHaveLength(1);
  });
});

describe('the curated open questions', () => {
  it("hold SGOV's replicator test with its seven mints, closed on 2026-11-11 by the role registry read, its contract in the emission set since 2026-11-24", () => {
    const sgov = OPEN_QUESTIONS.find((o) => o.id === 'rh-minters-sgov-replicator');
    expect(sgov).toMatchObject({ issuer: 'robinhood', pill: 'minters', state: 'green', tokens: [SGOV] });
    expect(sgov!.txs).toHaveLength(7);
    expect(sgov!.actions.map((a) => a.date)).toEqual(['2026-11-06', '2026-11-11', '2026-11-24']);
  });
  it("hold bStocks' missing address list on the issuer row", () => {
    expect(OPEN_QUESTIONS.find((o) => o.id === 'bstocks-no-published-list')).toMatchObject({ issuer: 'bstocks', pill: null, state: 'open' });
  });
});
