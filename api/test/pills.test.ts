import { describe, it, expect } from 'vitest';
import { applyOpenQuestions, greyPill, pillLabel, rollUp, type Pill, type PillItem } from '../src/pills.js';
import type { OpenQuestion } from '../src/open-questions.js';

const SGOV = '0x92fd66527192e3e61d4ddd13322aa222de86f9b5';
const SOXX = '0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38';
const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const ASOF = { kind: 'cursor', block: 110_000_000, time: '2026-11-09T18:00:00.000Z' } as const;

const item = (over: Partial<PillItem> = {}): PillItem => ({
  token: SGOV,
  symbol: 'SGOV',
  state: 'red',
  text: 'mint outside the emission set',
  txs: [tx(1)],
  since: null,
  actions: [],
  source: null,
  ...over,
});

const token = (state: Pill['state'], items: PillItem[] = []): Pill => ({
  name: 'minters',
  state,
  red: items.filter((i) => i.state === 'red').length,
  open: items.filter((i) => i.state === 'open').length,
  checked: state === 'grey' ? 0 : 1,
  total: 1,
  basis: 'attributed emission addresses',
  items,
  asOf: ASOF,
  note: null,
});

const question = (over: Partial<OpenQuestion> = {}): OpenQuestion => ({
  id: 'rh-minters-sgov-replicator',
  issuer: 'robinhood',
  pill: 'minters',
  state: 'open',
  tokens: [SGOV],
  txs: [tx(1)],
  title: 'Seven SGOV mints to one address not linked to Robinhood',
  detail: 'detail',
  since: '2026-11-06',
  actions: [{ date: '2026-11-06', what: 'Asked Robinhood support' }],
  ...over,
});

describe('rollUp', () => {
  it('one red among greens is red, with the count', () => {
    const p = rollUp('minters', [token('green'), token('red', [item()]), token('green')], 'basis', ASOF);
    expect([p.state, p.red, p.open, p.checked, p.total]).toEqual(['red', 1, 0, 3, 3]);
  });
  it('open and green is open', () => {
    const p = rollUp('minters', [token('green'), token('open', [item({ state: 'open' })])], 'basis', ASOF);
    expect([p.state, p.red, p.open]).toEqual(['open', 0, 1]);
  });
  it('red wins over open', () => {
    const p = rollUp('minters', [token('open', [item({ state: 'open' })]), token('red', [item({ txs: [tx(2)] })])], 'basis', ASOF);
    expect(p.state).toBe('red');
  });
  it('all grey is grey', () => {
    const p = rollUp('supply', [token('grey'), token('grey')], 'basis', null);
    expect([p.state, p.checked, p.total]).toEqual(['grey', 0, 2]);
  });
  it('greens and greys are green, partly checked', () => {
    const p = rollUp('supply', [token('green'), token('grey'), token('green')], 'basis', ASOF);
    expect([p.state, p.checked, p.total]).toEqual(['green', 2, 3]);
    expect(pillLabel({ ...p, name: 'supply' })).toBe('Supply, 2 of 3 checked');
  });
  it('issuer-level items (token null) count', () => {
    const p = rollUp('token_list', [token('green')], 'basis', ASOF, [item({ token: null, symbol: null, state: 'open', txs: [] })]);
    expect([p.state, p.open, p.items.length]).toEqual(['open', 1, 1]);
  });
  it('no tokens and no items is grey', () => {
    expect(rollUp('issuer_actions', [], 'basis', null).state).toBe('grey');
  });
});

describe('pillLabel', () => {
  const base = rollUp('multiplier', [token('green')], 'basis', ASOF);
  it('names the pill alone when it adds up or is not checked', () => {
    expect(pillLabel(base)).toBe('Multiplier');
    expect(pillLabel(greyPill('issuer_actions', 'not checked yet'))).toBe('Issuer actions');
  });
  it('carries counts', () => {
    expect(pillLabel({ ...base, state: 'open', open: 4, name: 'minters' })).toBe('Minters, 4 open');
    expect(pillLabel({ ...base, state: 'red', red: 1, open: 2 })).toBe('Multiplier, 1 + 2 open');
    expect(pillLabel({ ...base, state: 'red', red: 3, name: 'token_list' })).toBe('Token list, 3');
    expect(pillLabel({ ...base, state: 'green', checked: 180, total: 203, name: 'supply' })).toBe('Supply, 180 of 203 checked');
    expect(pillLabel({ ...base, state: 'open', open: 1, checked: 200, total: 203, name: 'minters' })).toBe('Minters, 1 open, 200 of 203 checked');
  });
});

describe('greyPill', () => {
  it('is grey with its note and as-of', () => {
    const p = greyPill('supply', 'facts read on 2026-11-09', { kind: 'facts', day: '2026-11-09' });
    expect([p.state, p.red, p.open, p.checked, p.total, p.note]).toEqual(['grey', 0, 0, 0, 0, 'facts read on 2026-11-09']);
    expect(p.asOf).toEqual({ kind: 'facts', day: '2026-11-09' });
  });
});

describe('applyOpenQuestions', () => {
  it("an open entry with SGOV's txs turns the red item open, with since and what pegproof did", () => {
    const p = applyOpenQuestions(token('red', [item()]), 'robinhood', [question()]);
    expect([p.state, p.red, p.open]).toEqual(['open', 0, 1]);
    expect(p.items[0]).toMatchObject({ state: 'open', since: '2026-11-06', actions: [{ date: '2026-11-06', what: 'Asked Robinhood support' }] });
  });
  it('a green entry removes the open item it explains, and the pill is green', () => {
    const p = applyOpenQuestions(token('open', [item({ state: 'open' })]), 'robinhood', [question({ state: 'green' })]);
    expect([p.state, p.red, p.open, p.items]).toEqual(['green', 0, 0, []]);
  });
  it('a match by tx wins over a match by token', () => {
    const items = [item({ txs: [tx(1)] }), item({ txs: [tx(2)] })];
    const byTx = question({ id: 'by-tx', state: 'green', tokens: [], txs: [tx(2)] });
    const byToken = question({ id: 'by-token', state: 'open', txs: [] });
    const p = applyOpenQuestions(token('red', items), 'robinhood', [byToken, byTx]);
    expect(p.items.map((i) => [i.txs[0], i.state])).toEqual([[tx(1), 'open']]);
  });
  it('ignores entries for another issuer or another pill', () => {
    const p0 = token('red', [item()]);
    expect(applyOpenQuestions(p0, 'robinhood', [question({ issuer: 'coinbase' })]).items[0].state).toBe('red');
    expect(applyOpenQuestions(p0, 'robinhood', [question({ pill: 'multiplier' })]).items[0].state).toBe('red');
    expect(applyOpenQuestions(p0, 'robinhood', [question({ issuer: 'ondo' })])).toEqual(p0);
  });
  it('never adds an item no finding produced', () => {
    const p = applyOpenQuestions(token('green'), 'robinhood', [question({ tokens: [SOXX], txs: [] })]);
    expect([p.state, p.items]).toEqual(['green', []]);
  });
  it('a red entry keeps the item red', () => {
    const p = applyOpenQuestions(token('open', [item({ state: 'open' })]), 'robinhood', [question({ state: 'red' })]);
    expect([p.state, p.red, p.open]).toEqual(['red', 1, 0]);
  });
});
