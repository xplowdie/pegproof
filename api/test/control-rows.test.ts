import { describe, it, expect } from 'vitest';
import { controlRow, controlRows, issuerRows, type Comparison } from '../src/comparison.js';
import { robinhoodPills } from '../src/pills/robinhood.js';
import { coinbasePills, placeholderPills } from '../src/pills/coinbase.js';
import { CORPORATE_ACTIONS, ISSUER_FACTS, MINTERS_HISTORY, OPEN_QUESTIONS } from '../src/curated.gen.js';
import type { ComparisonData, SiteSnapshot } from '../src/reads.js';
import { SGOV_HISTORY } from './helpers/sgov-history.js';

const NOW = new Date('2026-11-10T12:00:00Z');
const SNAPSHOT = {
  as_of_time: '2026-11-10T11:50:00Z',
  as_of_block: 110_880_000,
  last_event_block: 110_880_000,
  tokens: [],
  history: { total: 203, match: 203, mismatch: 0, ledger_behind: 0, checked_at: '2026-11-10T11:00:00Z' },
} as unknown as SiteSnapshot;


/** SGOV's question as it stood until 2026-11-11 (open), to keep the open path under test now that it is closed. */
const SGOV_OPEN = OPEN_QUESTIONS.map((q) => (q.id === 'rh-minters-sgov-replicator' ? { ...q, state: 'open' as const } : q));

function cmp(snapshot: SiteSnapshot | null = SNAPSHOT, questions = OPEN_QUESTIONS): Comparison {
  const data: ComparisonData = { snapshot, listDay: '2026-11-10', listFindings: [], minterExceptions: { rows: [], capped: false }, detectorBacklogFrom: null, latestWeek: null };
  return { data, b20: null, rh: robinhoodPills(data, null, NOW, { history: SGOV_HISTORY, questions }), cb: coinbasePills(null, CORPORATE_ACTIONS, false, NOW) };
}

const row = (c: Comparison, id: string) => controlRows(c).find((r) => r.id === id)!;
const slice = (c: Comparison, id: string, q: string) => row(c, id).slices!.find((s) => s.question === q)!;

describe('controlRows', () => {
  it('Robinhood: supply green with 203 of 203 from the snapshot history', () => {
    expect(slice(cmp(), 'robinhood', 'supply')).toMatchObject({ mark: 'green', text: '203 of 203 tokens match every mint and burn, checked every 10 minutes' });
    expect(slice(cmp(null), 'robinhood', 'supply')).toMatchObject({ mark: 'grey', text: 'not checked yet' });
  });

  it('Robinhood: a token still loading its history is said, and is not a difference', () => {
    const loading = { ...SNAPSHOT, history: { total: 205, match: 204, mismatch: 0, ledger_behind: 0, loading: 1, checked_at: SNAPSHOT!.history!.checked_at } };
    expect(slice(cmp(loading), 'robinhood', 'supply')).toMatchObject({
      mark: 'green',
      text: '204 of 205 tokens match every mint and burn, checked every 10 minutes; 1 still loading its history',
    });
  });

  it("Robinhood: create is open while an open question stands, one key once it is closed", () => {
    expect(slice(cmp(SNAPSHOT, SGOV_OPEN), 'robinhood', 'create').mark).toBe('open');
    expect(slice(cmp(), 'robinhood', 'create').mark).toBe('orange');
  });

  it('the answers read on 2026-11-11: Robinhood one key, Ondo and xStocks protected changes', () => {
    const c = cmp();
    expect(['change', 'freeze', 'multiplier'].map((q) => slice(c, 'robinhood', q).mark)).toEqual(['orange', 'orange', 'orange']);
    expect(slice(c, 'ondo', 'change').mark).toBe('green');
    expect(slice(c, 'xstocks', 'change').mark).toBe('green');
    expect(slice(c, 'xstocks', 'create').mark).toBe('orange');
  });

  it('bStocks has its five slices, read from contracts found on chain and their verified code', () => {
    expect(row(cmp(), 'bstocks').slices).toHaveLength(5);
    expect(slice(cmp(), 'bstocks', 'multiplier').mark).toBe('orange');
    expect(slice(cmp(), 'bstocks', 'supply').mark).toBe('grey');
  });

  it("Coinbase with B20 off: supply grey, 'with the first B20 report'", () => {
    expect(slice(cmp(), 'coinbase', 'supply')).toMatchObject({ mark: 'grey', text: 'with the first B20 report' });
  });

  it("rows follow issuerRows' order, five slices in the questions' order", () => {
    const c = cmp();
    expect(controlRows(c).map((r) => r.id)).toEqual(issuerRows(c).map((r) => r.id));
    expect(row(c, 'ondo').slices!.map((s) => s.question)).toEqual(['create', 'change', 'freeze', 'multiplier', 'supply']);
    expect(row(c, 'ondo').slices![0]!.sources.length).toBeGreaterThan(0);
  });
});

describe("controlRows: Robinhood's record of use", () => {
  const record = {
    registry: '0xe10b6f6b275de231345c20d14ab812db62151b00', since_block: 7_662, read_through_block: 110_880_000, read_at: '2026-11-10T11:50:00Z', complete: true,
    blocked: { events: 1, addresses: 1, unblocked: 0, still_blocked: [{ account: '0x' + '1'.repeat(40), at: { block: 43_543, time: '2026-06-08T20:01:33Z', tx: '0x01' } }], last: { block: 43_543, time: '2026-06-08T20:01:33Z', tx: '0x01' }, days: [] },
    paused: { count: 0, uses: [] },
    code: { changes: 0, implementation: null, last_change: null },
    roles: { granted: 1, revoked: 0, changes: [{ role: 'PAUSER_ROLE', account: '0x' + '2'.repeat(40), granted: true, at: { block: 7_662, time: '2026-05-21T22:16:00Z', tx: '0x02' } }] },
    burns: { total: 10, from_own: 10, since_block: 144_211, through_block: 110_880_000, counted_on: '2026-11-10', other_accounts: [] },
  };
  const withRecord = () => cmp({ ...SNAPSHOT, control: record } as SiteSnapshot);

  it('the create, change and freeze answers carry it; multiplier and supply do not', () => {
    const r = controlRows(withRecord(), NOW).find((x) => x.id === 'robinhood')!;
    const uses = Object.fromEntries(r.slices!.map((s) => [s.question, (s.uses ?? []).map((u) => u.text)]));
    expect(uses.freeze).toEqual(['Paused every token: never since 21 May 2026.', 'Blocked 1 address since 21 May 2026, 1 still blocked; last on 8 June 2026.', 'Burns taken from a holder: none of 10 since block 144,211.', 'Pause one token: not read yet.', 'Price-oracle pause: not read yet.']);
    expect(uses.change).toEqual(['Code replaced: never since 21 May 2026.']);
    expect(uses.create).toHaveLength(1);
    expect(uses.multiplier).toEqual([]);
    expect(uses.supply).toEqual([]);
  });

  it("no other issuer carries Robinhood's record: Ondo and xStocks only their dated lines, without a stamp", () => {
    for (const r of controlRows(withRecord(), NOW).filter((x) => x.id !== 'robinhood'))
      for (const s of r.slices ?? []) {
        if (r.id === 'ondo' || r.id === 'xstocks') for (const u of s.uses ?? []) expect(u, r.id).toMatchObject({ status: 'adds', stamp: null, detail: null, text: expect.stringMatching(/ Read on \d{4}-\d{2}-\d{2}\.$/) });
        else expect(s.uses ?? [], r.id).toEqual([]);
      }
  });

  it('with no record read yet, the three answers say so in the dashed state', () => {
    const r = controlRows(cmp(), NOW).find((x) => x.id === 'robinhood')!;
    expect(r.slices!.find((s) => s.question === 'freeze')!.uses).toEqual([{ status: 'unchecked', text: 'Record of use not read yet.', stamp: null, detail: null }]);
  });
});

describe('dated uses for the issuers read by the script', () => {
  it("Ondo's answers carry their dated uses under each slice; a slice without uses has none", () => {
    const facts = structuredClone(ISSUER_FACTS.find((f) => f.issuer === 'ondo')!);
    facts.answers!.change.uses = [{ text: 'On Ethereum, code replaced: never since 3 September 2025.', read_on: '2026-11-19', block: 26_447_895 }];
    const r = controlRow('ondo', facts, placeholderPills('ondo', facts.read_on), { mark: 'grey', text: 'not checked yet', short: 'Not checked yet' }, { control: null, now: NOW });
    expect(r.slices!.find((s) => s.question === 'change')!.uses).toEqual([{ status: 'adds', text: 'On Ethereum, code replaced: never since 3 September 2025. Read on 2026-11-19.', stamp: null, detail: null }]);
    expect(r.slices!.find((s) => s.question === 'multiplier')!.uses).toBeUndefined();
  });
});

describe("bStocks' row is marked found on chain", () => {
  it("the home row says where its tokens come from: found on chain, not on an issuer list", () => {
    const b = issuerRows(cmp()).find((r) => r.id === 'bstocks')!;
    const n = ISSUER_FACTS.find((f) => f.issuer === 'bstocks')!.found_on_chain!.tokens;
    expect(b.where).toBe(`BNB Chain, ${n} contracts found on chain, not on an issuer list`);
  });
});
