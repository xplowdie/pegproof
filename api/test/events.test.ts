import { describe, it, expect } from 'vitest';
import { controlEvents, eventsOf } from '../src/events.js';
import { RECORD, NEW_CONTRACT, acct, ref } from './helpers/control-record.js';
import type { Comparison } from '../src/comparison.js';
import { robinhoodPills } from '../src/pills/robinhood.js';
import { coinbasePills } from '../src/pills/coinbase.js';
import { CORPORATE_ACTIONS, MINTERS_HISTORY, OPEN_QUESTIONS } from '../src/curated.gen.js';
import type { ComparisonData } from '../src/reads.js';
import type { PillItem } from '../src/pills.js';
import { SGOV_HISTORY } from './helpers/sgov-history.js';
import { changeItem } from '../src/pills/multiplier.js';

const NOW = new Date('2026-11-10T12:00:00Z');
const DATA: ComparisonData = {
  snapshot: null,
  listDay: '2026-11-10',
  listFindings: [],
  minterExceptions: { rows: [], capped: false },
  detectorBacklogFrom: null,
  latestWeek: null,
};


/** SGOV's question as it stood until 2026-11-11 (open), to keep the open path under test now that it is closed. */
const SGOV_OPEN = OPEN_QUESTIONS.map((q) => (q.id === 'rh-minters-sgov-replicator' ? { ...q, state: 'open' as const } : q));

function cmp(questions = OPEN_QUESTIONS): Comparison {
  return { data: DATA, b20: null, rh: robinhoodPills(DATA, null, NOW, { history: SGOV_HISTORY, questions }), cb: coinbasePills(null, CORPORATE_ACTIONS, false, NOW) };
}

const item = (over: Partial<PillItem>): PillItem => ({
  token: '0x' + 'c'.repeat(40), symbol: 'SOXX', state: 'red', text: 'The 3-for-1 split took effect a trading day early.', txs: ['0x' + '1'.repeat(64)], since: '2026-11-04', actions: [], source: null, ...over,
});

describe('eventsOf', () => {
  it("an open question (SGOV's, as it stood until 2026-11-11) is an open event on create, dated by its since", () => {
    const sgov = eventsOf(cmp(SGOV_OPEN), []).find((e) => e.symbol === 'SGOV');
    expect(sgov).toMatchObject({ issuer: 'robinhood', question: 'create', state: 'open', day: '2026-11-06' });
    expect(sgov!.href).toMatch(/^\/t\/0x/);
  });

  it('with MULTIPLIER_PILL off there is no multiplier event; a multiplier item becomes one', () => {
    const off = cmp();
    expect(eventsOf(off, []).filter((e) => e.question === 'multiplier')).toEqual([]);
    const on = cmp();
    on.rh.issuer.multiplier = { ...on.rh.issuer.multiplier, red: 1, items: [item({})] };
    expect(eventsOf(on, []).find((e) => e.question === 'multiplier')).toMatchObject({ issuer: 'robinhood', state: 'red', day: '2026-11-04', symbol: 'SOXX' });
  });

  it("a red multiplier change is dated by the day it happened, not by the day it was read", () => {
    const at = (iso: string) => Date.parse(iso) / 1000;
    const E18 = 10n ** 18n;
    const red = changeItem({
      token: '0x' + '5'.repeat(40), underlying: 'SOXX', from: E18.toString(), to: (3n * E18).toString(), effective_at: at('2026-11-04T14:30:00Z'),
      txs: [{ tx_hash: '0x' + '9'.repeat(64), log_index: 1, block_time: at('2026-11-04T14:30:00Z') }], state: 'red', reason: 'split_date_differs', action_id: null, reverted_at: at('2026-11-04T17:32:00Z'),
    }, 'SOXX')!;
    const c = cmp();
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, red: 1, items: [red], asOf: { kind: 'cursor', block: 1, time: '2026-11-10T11:50:00Z' } };
    expect(eventsOf(c, []).find((e) => e.question === 'multiplier')).toMatchObject({ state: 'red', day: '2026-11-04' });
    // An exception is not open: the pill says no "Open since" for it.
    expect(red.since).toBeNull();
  });

  it("a curated open question keeps its own date, not the day of the change it covers", () => {
    const c = cmp();
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, open: 1, items: [item({ symbol: 'MOD', state: 'open', since: '2026-11-23', day: '2026-11-18' })] };
    expect(eventsOf(c, []).find((e) => e.question === 'multiplier')).toMatchObject({ state: 'open', day: '2026-11-23' });
  });

  it("a Coinbase token's event links to its stock's page, which exists for a stock only Coinbase lists too; a Robinhood token's to its address", () => {
    const c = cmp();
    const base = (symbol: string) => item({ token: '0xb2' + '0'.repeat(38), symbol, state: 'open', since: '2026-11-16' });
    c.cb.issuer.multiplier = { ...c.cb.issuer.multiplier, open: 2, items: [base('MRVLc'), base('INFYc')] };
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, red: 1, items: [item({})] };
    const href = (symbol: string) => eventsOf(c, []).find((e) => e.symbol === symbol)!.href;
    expect(href('MRVLc')).toBe('/t/MRVL');
    expect(href('INFYc')).toBe('/t/INFY');
    expect(href('SOXX')).toBe('/t/0x' + 'c'.repeat(40));
  });

  it("Coinbase's uses reach eventsOf only when passed, newest first with the other events", () => {
    const u = { day: '2026-11-19', kind: 'redeem_paused' as const, tokens: ['SNDKc'], token_count: 1, on_manager: false, role: null, account: null, policy: null, scopes: [], features: [], entries: 0, senders: [], txs: ['0x' + 'e'.repeat(64)], more: 0, logs: 1 };
    const c = cmp();
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, red: 1, items: [item({ since: '2026-11-04' })] };
    expect(eventsOf(c, []).filter((e) => e.issuer === 'coinbase')).toEqual([]);
    const all = eventsOf(c, [], null, [u]);
    expect(all.find((e) => e.issuer === 'coinbase')).toMatchObject({ kind: 'use', day: '2026-11-19', plain: 'Coinbase paused redemptions of SNDKc' });
    expect(all.map((e) => e.day)).toEqual([...all.map((e) => e.day)].sort().reverse());
  });

  it("today's data: SGOV's closed question is no event", () => {
    expect(eventsOf(cmp(), []).find((e) => e.symbol === 'SGOV')).toBeUndefined();
  });

  it('with B20 off there is no Coinbase event', () => {
    expect(eventsOf(cmp(), []).filter((e) => e.issuer === 'coinbase')).toEqual([]);
  });

  it('look-alikes group by first-seen day', () => {
    const events = eventsOf(cmp(), [
      { first_seen: '2026-11-08', ticker: 'SNDK' },
      { first_seen: '2026-11-08', ticker: 'PLTR' },
      { first_seen: '2026-10-25', ticker: 'NVDA' },
    ]);
    const look = events.filter((e) => e.question === null && e.text.includes('look-alike'));
    expect(look.map((e) => [e.day, e.text])).toEqual([
      ['2026-11-08', '2 look-alikes of SNDK, PLTR catalogued'],
      ['2026-10-25', '1 look-alike of NVDA catalogued'],
    ]);
    const twice = eventsOf(cmp(), [{ first_seen: '2026-10-21', ticker: 'AMC' }, { first_seen: '2026-10-21', ticker: 'AMC' }, { first_seen: '2026-10-21', ticker: 'GME' }]);
    expect(twice.find((e) => e.day === '2026-10-21')!.text).toBe('3 look-alikes of AMC (2), GME catalogued');
    expect(look[0]).toMatchObject({ issuer: 'robinhood', state: null, txs: [] });
  });

  it('newest first', () => {
    const c = cmp();
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, red: 1, items: [item({ since: '2026-11-09' })] };
    const days = eventsOf(c, [{ first_seen: '2026-10-01', ticker: 'AAPL' }]).map((e) => e.day);
    expect(days).toEqual([...days].sort().reverse());
    expect(days[0]).toBe('2026-11-09');
  });

  // /events shows each event's kind as a chip in words.
  it('each event says what kind it is: exception, open question, copycats, record of use', () => {
    const c = cmp(SGOV_OPEN);
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, red: 1, items: [item({})] };
    const events = eventsOf(c, [{ first_seen: '2026-11-09', ticker: 'NVDA' }], RECORD);
    for (const e of events) {
      if (e.state === 'red') expect(e.kind, e.text).toBe('exception');
      if (e.state === 'open') expect(e.kind, e.text).toBe('open');
      if (e.href === '/robinhood#record') expect(e.kind, e.text).toBe('use');
    }
    expect(events.find((e) => e.text.includes('look-alike'))!.kind).toBe('copycats');
    expect(new Set(events.map((e) => e.kind))).toEqual(new Set(['exception', 'open', 'copycats', 'use']));
  });
});

describe("controlEvents: Robinhood's uses of its powers, one event per UTC day and kind", () => {
  const ROBINHOOD = { issuer: 'robinhood', symbol: null, state: null, href: '/robinhood#record' };

  it('the record as read on 2026-11-18, newest first', () => {
    const events = controlEvents(RECORD);
    expect(events.map((e) => [e.day, e.text, e.question])).toEqual([
      ['2026-11-10', `MINTER_ROLE and BURNER_ROLE granted to ${NEW_CONTRACT}`, 'create'],
      ['2026-11-02', 'Blocked an account once', 'freeze'],
      ['2026-06-30', 'Paused every token', 'freeze'],
      ['2026-06-08', 'Blocked accounts 246 times and unblocked accounts 3 times (246 transactions; the first 10 linked)', 'freeze'],
      ['2026-05-21', `PAUSER_ROLE granted to ${acct(900)}`, 'create'],
    ]);
    for (const e of events) expect(e).toMatchObject(ROBINHOOD);
  });

  it("a day's blocks are one event carrying all the day's listed transactions", () => {
    const [, nov2, , june8] = controlEvents(RECORD);
    expect(nov2!.txs).toEqual(['0x' + 'a'.repeat(64)]);
    expect(june8!.txs).toEqual(RECORD.blocked.days[1]!.txs);
    const unblockOnly = { ...RECORD, blocked: { ...RECORD.blocked, days: [{ day: '2026-07-01', blocked: 0, unblocked: 2, txs: ['0x' + 'b'.repeat(64)], more: 0 }] } };
    expect(controlEvents(unblockOnly).find((e) => e.day === '2026-07-01')!.text).toBe('Unblocked accounts 2 times');
    // A count of block events, never of addresses: the same account blocked twice in a day counts twice.
    for (const e of controlEvents(RECORD)) expect(e.text).not.toMatch(/\d+ address/);
  });

  it('the pause and its unpause in one event; an unpause on a later day is its own', () => {
    const pause = controlEvents(RECORD).find((e) => e.text === 'Paused every token')!;
    expect(pause.txs).toEqual([RECORD.paused.uses[0]!.paused.tx, RECORD.paused.uses[0]!.unpaused!.tx]);
    const overnight = { ...RECORD, paused: { count: 2, uses: [{ paused: ref(700_000, '2026-07-02T23:59:00.000Z'), unpaused: ref(700_100, '2026-07-03T00:01:00.000Z') }, { paused: ref(700_050, '2026-07-02T23:59:30.000Z'), unpaused: null }] } };
    const days = controlEvents(overnight).filter((e) => e.day.startsWith('2026-07'));
    expect(days.map((e) => [e.day, e.text])).toEqual([
      ['2026-07-03', 'Unpaused every token'],
      ['2026-07-02', 'Paused every token 2 times'],
    ]);
  });

  it('a code change is one event on its day', () => {
    const replaced = { ...RECORD, code: { changes: 1, implementation: acct(77), last_change: ref(117_000_000, '2026-11-17T00:00:00.000Z') } };
    expect(controlEvents(replaced)[0]).toMatchObject({ ...ROBINHOOD, day: '2026-11-17', text: 'Code replaced', question: 'change', txs: [ref(117_000_000, '').tx] });
  });

  it('a revoke reads "revoked from"', () => {
    const revoked = { ...RECORD, roles: { ...RECORD.roles, changes: [{ role: 'MINTER_ROLE', account: acct(5), granted: false, at: ref(117_100_000, '2026-11-18T10:00:00.000Z') }] } };
    expect(controlEvents(revoked)[0]!.text).toBe(`MINTER_ROLE revoked from ${acct(5)}`);
  });

  it('no record, or one not read through, is no event', () => {
    expect(controlEvents(null)).toEqual([]);
    expect(controlEvents(undefined)).toEqual([]);
    expect(controlEvents({ ...RECORD, complete: false })).toEqual([]);
  });

  it('eventsOf merges them among the others, newest first', () => {
    const c = cmp();
    c.rh.issuer.multiplier = { ...c.rh.issuer.multiplier, red: 1, items: [item({ since: '2026-11-04' })] };
    const all = eventsOf(c, [{ first_seen: '2026-11-08', ticker: 'SNDK' }], RECORD);
    const days = all.map((e) => e.day);
    expect(days).toEqual([...days].sort().reverse());
    expect(all.map((e) => e.text)).toContain('Paused every token');
    expect(all.findIndex((e) => e.text.startsWith('MINTER_ROLE'))).toBeLessThan(all.findIndex((e) => e.text.includes('look-alike')));
    expect(eventsOf(c, [])).toEqual(eventsOf(c, [], null));
  });
});
