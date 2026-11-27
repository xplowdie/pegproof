import { describe, expect, it } from 'vitest';
import type { B20View } from '../src/b20-read.js';
import type { Comparison, ControlRow } from '../src/comparison.js';
import { homeFigures } from '../src/home-figures.js';
import type { OpenQuestion } from '../src/open-questions.js';
import { listsTable } from '../src/stock-lists.js';
import { stockIndex } from '../src/stocks.js';
import { catalogueLookAlikes } from '../src/this-week.js';
import { REGISTRY } from '../src/registry.gen.js';

const NOW = new Date('2026-11-17T12:00:00.000Z');
const TIME = '2026-11-17T11:58:00.000Z';
type History = { total: number; match: number; mismatch: number; ledger_behind: number; loading?: number; checked_at?: string; oldest_checked_at?: string; oldest_snap_block?: number; newest_snap_block?: number };
const cmp = (history: History | null, opts: { snapshot?: boolean; b20?: B20View | null } = {}) =>
  ({
    data: { snapshot: opts.snapshot === false ? null : { as_of_time: TIME, as_of_block: 116_453_626, last_event_block: 1, tokens: [], ...(history ? { history: { checked_at: TIME, ...history } } : {}) } },
    b20: opts.b20 ?? null,
  }) as unknown as Comparison;
const B20 = { summary: { version: 1, built_at: TIME, list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: 0 }, tokens: [] }, lastBlock: 1, cursorTime: TIME } as unknown as B20View;
const row = (id: ControlRow['id'], slices: boolean) => ({ id, name: id, where: '', page: `/${id}`, value: null, slices: slices ? [] : null }) as ControlRow;
const ROWS = [row('robinhood', true), row('xstocks', true), row('ondo', true), row('coinbase', true), row('bstocks', false)];
const ALL = { total: 203, match: 203, mismatch: 0, ledger_behind: 0 };
const question = (issuer: OpenQuestion['issuer'], state: OpenQuestion['state']) => ({ id: `${issuer}-${state}`, issuer, pill: null, state, tokens: [], txs: [], title: 't', detail: 'd', since: '2026-11-01' }) as unknown as OpenQuestion;

describe('homeFigures', () => {
  it('the equation is "=" only when every token matches', () => {
    expect(homeFigures(cmp(ALL), ROWS, NOW, undefined, 203).equation).toEqual({ status: 'adds', total: 203, match: 203, mismatch: 0, pending: 0, loading: 0, blocks: null, time: TIME });
  });
  it('a mismatch is "≠"', () => {
    expect(homeFigures(cmp({ total: 203, match: 201, mismatch: 2, ledger_behind: 0 }), ROWS, NOW).equation?.status).toBe('differs');
  });
  it('tokens waiting for the ledger leave it not checked yet', () => {
    expect(homeFigures(cmp({ total: 203, match: 200, mismatch: 0, ledger_behind: 3 }), ROWS, NOW, undefined, 203).equation).toMatchObject({ status: 'unchecked', pending: 3 });
  });
  // ANT on 2026-11-20: its history since launch was loading overnight; that is not "not checked yet".
  it('a token still loading its history is counted apart from the ones not checked yet', () => {
    expect(homeFigures(cmp({ total: 205, match: 204, mismatch: 0, ledger_behind: 0, loading: 1 }), ROWS, NOW, undefined, 205).equation).toMatchObject({
      status: 'unchecked', total: 205, match: 204, mismatch: 0, pending: 0, loading: 1,
    });
  });
  it('the stamp reads the history check, not the snapshot: its oldest check and the blocks compared', () => {
    const old = '2026-11-17T11:00:00.000Z';
    const eq = homeFigures(cmp({ ...ALL, checked_at: '2026-11-17T11:01:00.000Z', oldest_checked_at: old, oldest_snap_block: 116_400_000, newest_snap_block: 116_400_120 }), ROWS, NOW, undefined, 203).equation;
    expect(eq).toMatchObject({ blocks: { from: 116_400_000, to: 116_400_120 }, time: old });
  });
  it('older site JSON without the span: the newest check time, no block', () => {
    const eq = homeFigures(cmp({ ...ALL, checked_at: '2026-11-17T11:01:00.000Z' }), ROWS, NOW, undefined, 203).equation;
    expect(eq).toMatchObject({ blocks: null, time: '2026-11-17T11:01:00.000Z' });
  });
  it('no snapshot, no history, or no tokens: no equation', () => {
    expect(homeFigures(cmp(ALL, { snapshot: false }), ROWS, NOW).equation).toBeNull();
    expect(homeFigures(cmp(null), ROWS, NOW).equation).toBeNull();
    expect(homeFigures(cmp({ total: 0, match: 0, mismatch: 0, ledger_behind: 0 }), ROWS, NOW).equation).toBeNull();
  });
  it('a token without a proof row yet leaves the equation unchecked: the left side counts the registry, not the proofs', () => {
    expect(homeFigures(cmp({ total: 202, match: 202, mismatch: 0, ledger_behind: 0 }), ROWS, NOW, undefined, 203).equation).toMatchObject({ status: 'unchecked', total: 203, match: 202, pending: 1 });
  });
  it('the registry is the default count of tokens on-chain', () => {
    expect(homeFigures(cmp(ALL), ROWS, NOW).equation?.total).toBe(REGISTRY.length);
  });
  it('issuers compared, and those with at least one answer read from their contracts', () => {
    const grey = (id: ControlRow['id']) => ({ ...row(id, true), slices: ['create', 'change', 'freeze', 'multiplier', 'supply'].map((q) => ({ question: q, mark: 'grey', text: 't', summary: 's', short: 'Not read yet', sources: [] })) }) as unknown as ControlRow;
    const read = (id: ControlRow['id']) => ({ ...row(id, true), slices: [{ question: 'create', mark: 'orange', text: 't', summary: 's', short: 'One key', sources: [] }] }) as unknown as ControlRow;
    expect(homeFigures(cmp(ALL), [read('robinhood'), read('xstocks'), read('ondo'), grey('coinbase'), row('bstocks', false)], NOW).issuers).toEqual({ shown: 5, read: 3 });
  });
  it('stocks tokenized (on a published list, as /compare counts them) and the "on all" overlap, three lists while B20 is off', () => {
    const f = homeFigures(cmp(ALL), ROWS, NOW).stocks;
    const t = listsTable(stockIndex(), null);
    const every = t.overlaps.find((o) => o.id === 'every')!;
    expect(f).toEqual({ total: t.total, every: { count: every.count, label: 'on all three' } });
    expect(f.total).toBeLessThan(stockIndex().size);
  });
  it('copycat contracts, and those first seen in the last seven days', () => {
    const all = catalogueLookAlikes();
    const f = homeFigures(cmp(ALL), ROWS, NOW).copycats;
    expect(f.total).toBe(all.length);
    expect(f.week).toBe(all.filter((l) => l.first_seen >= '2026-11-11' && l.first_seen <= '2026-11-17').length);
  });
  it("open questions: Coinbase's only once the B20 switch is on", () => {
    const qs = [question('robinhood', 'open'), question('robinhood', 'green'), question('coinbase', 'open')];
    expect(homeFigures(cmp(ALL), ROWS, NOW, qs).open).toBe(1);
    expect(homeFigures(cmp(ALL, { b20: B20 }), ROWS, NOW, qs).open).toBe(2);
  });
});
