import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { DETECTORS_BEHIND_BLOCKS, robinhoodPills } from '../src/pills/robinhood.js';
import { MULTIPLIER_BASIS, robinhoodMultiplierVerdicts } from '../src/pills/multiplier.js';
import { pillLabel } from '../src/pills.js';
import { DETECTOR_BACKLOG_SCAN, readComparisonData, type ComparisonData, type MinterException, type SiteSnapshot } from '../src/reads.js';
import { MINTERS_HISTORY, OPEN_QUESTIONS } from '../src/curated.gen.js';
import { REGISTRY } from '../src/registry.gen.js';
import { SOXX, SOXX_EVENTS } from '../../registry/test/fixtures/soxx-events.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

import { SGOV_HISTORY, SGOV_OUTSIDE } from './helpers/sgov-history.js';

/** SGOV's question as it stood until 2026-11-11 (open), to keep the open-question mechanics under test now that it is closed. */
const SGOV_OPEN = OPEN_QUESTIONS.map((q) => (q.id === 'rh-minters-sgov-replicator' ? { ...q, state: 'open' as const } : q));

const NOW = new Date('2026-11-10T12:00:00.000Z');
const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const JNJ = '0x03dfbbe0ac4e7bcdafd08ed41a400326b77d8c80';
const VTI = '0x0594134df3f171a354d9c85ebd65b7a6148f6d09';
const SGOV = '0x92fd66527192e3e61d4ddd13322aa222de86f9b5';
const OUTSIDE = '0x00000000000000000000000000000000000000ee';
const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');

/** The hourly full-history check: an hour older than the snapshot cursor below. */
const CHECKED = '2026-11-10T10:55:00.000Z';
const snapshot = (block = 110_200_000): SiteSnapshot => ({
  as_of_time: '2026-11-10T11:55:00.000Z',
  as_of_block: block,
  last_event_block: block,
  tokens: [
    { address: ADBE, ticker: 'ADBE', history: { status: 'match', diff: '0', checked_at: CHECKED, snap_block: 110_199_000 } },
    { address: JNJ, ticker: 'JNJ', history: { status: 'mismatch', diff: '5', checked_at: CHECKED, snap_block: 110_199_040 } },
    { address: VTI, ticker: 'VTI', history: { status: 'ledger-behind', diff: null, checked_at: CHECKED, snap_block: 110_300_000 } },
  ] as unknown as SiteSnapshot['tokens'],
  history: { total: 3, match: 1, mismatch: 1, ledger_behind: 1, checked_at: CHECKED, oldest_checked_at: CHECKED, oldest_snap_block: 110_199_000, newest_snap_block: 110_199_040 },
});
/** Site JSON built before the collector carried the compared blocks (2026-11-18). */
const withoutBlocks = (s: SiteSnapshot): SiteSnapshot => ({
  ...s,
  tokens: s.tokens.map((t) => ({ ...t, history: t.history ? { status: t.history.status, diff: t.history.diff, checked_at: t.history.checked_at } : t.history })),
  history: { total: 3, match: 1, mismatch: 1, ledger_behind: 1, checked_at: CHECKED },
});

const r2 = (token: string, n: number, state: MinterException['state']): MinterException => ({
  token,
  tx_hash: tx(n),
  log_index: 0,
  block: 110_150_000 + n,
  to: OUTSIDE,
  state,
  opened_at: '2026-11-10T10:00:00.000Z',
});

const data = (over: Partial<ComparisonData> = {}): ComparisonData => ({
  snapshot: snapshot(),
  listDay: '2026-11-10',
  listFindings: [],
  minterExceptions: { rows: [], capped: false },
  detectorBacklogFrom: null,
  latestWeek: '2026-W45',
  ...over,
});

describe('robinhoodPills: Supply', () => {
  it('match green, mismatch red with the difference, ledger behind or absent not checked', () => {
    const { issuer, tokens } = robinhoodPills(data(), null, NOW);
    expect(tokens.get(ADBE)!.supply.state).toBe('green');
    expect(tokens.get(JNJ)!.supply.items[0]).toMatchObject({ state: 'red', symbol: 'JNJ' });
    expect(tokens.get(JNJ)!.supply.items[0]!.text).toContain('by 5 (raw units)');
    expect(tokens.get(VTI)!.supply.state).toBe('grey');
    expect([issuer.supply.state, issuer.supply.red, issuer.supply.checked, issuer.supply.total]).toEqual(['red', 1, 2, REGISTRY.length]);
    // The full-history check's own block and time, never the snapshot cursor's.
    expect(tokens.get(ADBE)!.supply.asOf).toEqual({ kind: 'cursor', block: 110_199_000, time: CHECKED });
    expect(tokens.get(JNJ)!.supply.asOf).toEqual({ kind: 'cursor', block: 110_199_040, time: CHECKED });
    expect(tokens.get(VTI)!.supply.asOf).toBeNull(); // ledger behind: nothing was compared
    // The issuer: every token was compared at or after the oldest block, checked at or after the oldest time.
    expect(issuer.supply.asOf).toEqual({ kind: 'cursor', block: 110_199_000, time: CHECKED });
  });

  it('site JSON without the compared blocks: no as-of rather than the snapshot cursor', () => {
    const { issuer, tokens } = robinhoodPills(data({ snapshot: withoutBlocks(snapshot()) }), null, NOW);
    expect(tokens.get(ADBE)!.supply.state).toBe('green');
    expect(tokens.get(ADBE)!.supply.asOf).toBeNull();
    expect(issuer.supply.asOf).toBeNull();
  });

  it('no snapshot: every token grey', () => {
    const { issuer } = robinhoodPills(data({ snapshot: null }), null, NOW);
    expect([issuer.supply.state, issuer.supply.asOf]).toEqual(['grey', null]);
  });
});

describe('robinhoodPills: Minters', () => {
  it("today's data: SGOV's question is closed (2026-11-11), its mints are explained, every token checked", () => {
    const { issuer, tokens } = robinhoodPills(data(), null, NOW);
    expect(issuer.minters.state).toBe('green');
    expect(tokens.get(SGOV)!.minters.state).toBe('green');
    expect([issuer.minters.checked, issuer.minters.total]).toEqual([REGISTRY.length, REGISTRY.length]);
  });

  it("an open question makes SGOV's seven mints one open item, every token checked", () => {
    const { issuer, tokens } = robinhoodPills(data(), null, NOW, { history: SGOV_HISTORY, questions: SGOV_OPEN });
    expect(pillLabel(issuer.minters)).toBe('Minters, 1 open');
    expect([issuer.minters.checked, issuer.minters.total]).toEqual([REGISTRY.length, REGISTRY.length]);
    const sgov = tokens.get(SGOV)!.minters;
    expect(sgov.items).toHaveLength(1);
    expect(sgov.items[0]).toMatchObject({ state: 'open', since: OPEN_QUESTIONS[0]!.since });
    expect(sgov.items[0]!.txs).toHaveLength(7);
    expect(tokens.get(ADBE)!.minters.state).toBe('green');
  });

  it('an R2 row under review is open, a confirmed one red; the history pass is not repeated', () => {
    const rows = [r2(ADBE, 1, 'needs_review'), r2(JNJ, 2, 'confirmed'), { ...r2(SGOV, 0, 'needs_review'), tx_hash: SGOV_OUTSIDE[0].tx_hash, log_index: SGOV_OUTSIDE[0].log_index }];
    const { issuer, tokens } = robinhoodPills(data({ minterExceptions: { rows, capped: false } }), null, NOW, { history: SGOV_HISTORY, questions: SGOV_OPEN });
    expect(tokens.get(ADBE)!.minters.state).toBe('open');
    expect(tokens.get(JNJ)!.minters.state).toBe('red');
    expect(tokens.get(SGOV)!.minters.items[0]!.txs).toHaveLength(7);
    expect(pillLabel(issuer.minters)).toBe('Minters, 1 + 2 open');
  });

  it('a token missing from the history pass is not checked', () => {
    const history = { ...SGOV_HISTORY, tokens: SGOV_HISTORY.tokens.filter((t) => t !== VTI) };
    const { issuer, tokens } = robinhoodPills(data(), null, NOW, { history, questions: SGOV_OPEN });
    expect(tokens.get(VTI)!.minters.state).toBe('grey');
    expect(pillLabel(issuer.minters)).toBe(`Minters, 1 open, ${REGISTRY.length - 1} of ${REGISTRY.length} checked`);
  });

  it('as of the detectors: caught up, slightly behind, behind by more than an hour', () => {
    const at = (backlog: number | null) => robinhoodPills(data({ detectorBacklogFrom: backlog }), null, NOW).issuer.minters;
    expect(at(null).asOf).toMatchObject({ block: 110_200_000 });
    expect([at(110_199_901).asOf, at(110_199_901).note]).toEqual([{ kind: 'cursor', block: 110_199_900, time: '2026-11-10T11:55:00.000Z' }, null]);
    const behind = 110_200_000 - DETECTORS_BEHIND_BLOCKS - 2;
    expect(at(behind).note).toBe(`detectors behind since block ${(behind - 1).toLocaleString('en-US')}`);
  });

  it('a cut list says so', () => {
    const { issuer } = robinhoodPills(data({ minterExceptions: { rows: [], capped: true } }), null, NOW);
    expect(issuer.minters.note).toContain('200 or more');
  });
});

describe('robinhoodPills: Token list', () => {
  it('each difference red with its kind and the list as source; a new listing open on the issuer; multiplier ignored', () => {
    const listFindings = [`missing:${ADBE}`, `symbol:${JNJ}:JNJX`, 'new:0x00000000000000000000000000000000000000ab', `multiplier:${VTI}`];
    const { issuer, tokens } = robinhoodPills(data({ listFindings }), null, NOW);
    expect(tokens.get(ADBE)!.token_list.items[0]).toMatchObject({ state: 'red', text: 'tracked here, not on the list', source: 'https://api.robinhood.com/rhj/assets' });
    expect(tokens.get(JNJ)!.token_list.items[0]!.text).toBe('the list gives another symbol');
    expect(tokens.get(VTI)!.token_list.state).toBe('green');
    expect(pillLabel(issuer.token_list)).toBe('Token list, 2 + 1 open');
    expect(issuer.token_list.asOf).toEqual({ kind: 'day', day: '2026-11-10' });
  });

  it('a list check older than two days is grey, in words', () => {
    const { issuer } = robinhoodPills(data({ listDay: '2026-11-07' }), null, NOW);
    expect([issuer.token_list.state, issuer.token_list.note]).toEqual(['grey', 'list not read since 2026-11-07']);
  });
});

describe('robinhoodPills: Multiplier and Issuer actions', () => {
  it('off: grey, not checked yet', () => {
    const { issuer } = robinhoodPills(data(), null, NOW);
    expect([issuer.multiplier.state, issuer.multiplier.note]).toEqual(['grey', 'not checked yet']);
  });

  it('on: SOXX red, the other tokens green', () => {
    const mult = robinhoodMultiplierVerdicts({ events: SOXX_EVENTS, lastBlock: 110_200_000, cursorTime: '2026-11-10T11:50:00.000Z' }, NOW);
    const { issuer, tokens } = robinhoodPills(data(), mult, NOW);
    expect(tokens.get(SOXX)!.multiplier.state).toBe('red');
    expect(tokens.get(ADBE)!.multiplier.state).toBe('green');
    expect(pillLabel(issuer.multiplier)).toBe('Multiplier, 1');
    expect(issuer.multiplier.basis).toBe(MULTIPLIER_BASIS);
    expect(tokens.get(ADBE)!.multiplier.basis).toBe(MULTIPLIER_BASIS);
  });

  it('a reader behind: grey with the note', () => {
    const mult = robinhoodMultiplierVerdicts({ events: SOXX_EVENTS, lastBlock: 1, cursorTime: '2026-11-10T09:00:00.000Z' }, NOW);
    const { issuer } = robinhoodPills(data(), mult, NOW);
    expect([issuer.multiplier.state, issuer.multiplier.note]).toEqual(['grey', 'reader behind since 2026-11-10 09:00 UTC']);
  });

  it('Issuer actions are grey', () => {
    expect(robinhoodPills(data(), null, NOW).issuer.issuer_actions.state).toBe('grey');
  });
});

describe('readComparisonData', () => {
  it('one statement, a few rows: snapshot, list check, R2 mints, detector backlog, latest week', async () => {
    await applySchema(env.DB);
    const snap = snapshot();
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(snap), snap.as_of_time, snap.as_of_block).run();
    await env.DB.prepare(
      "INSERT INTO robinhood_list_check (id, last_check_day, consecutive_failures, last_ok_at, open_findings) VALUES (1, '2026-11-10', 0, '2026-11-10T00:10:00.000Z', ?)"
    )
      .bind(JSON.stringify([`missing:${ADBE}`]))
      .run();
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')").bind(ADBE).run();
    await env.DB.prepare(
      `INSERT INTO anomalies (token_id, opened_at, rule, magnitude, state, window_from_block, window_to_block, explanation, trigger_tx_hash, trigger_log_index)
       VALUES (1, '2026-11-10T10:00:00.000Z', 'R2', '5', 'needs_review', 110150001, 110150001, ?, ?, 3)`
    )
      .bind(`mint outside known emission set: to=${OUTSIDE} value=5`, tx(1))
      .run();
    await env.DB.prepare('INSERT INTO ingest_dirty (token_id, from_block, to_block) VALUES (1, 110199000, 110199100)').run();
    await env.DB.prepare("INSERT INTO dirty_watermarks (consumer, last_id) VALUES ('detectors', 0)").run();

    const { proxy, counts } = budgetDb(env.DB);
    const d = await readComparisonData(proxy);
    expect(counts.statements).toBe(1);
    expect(d.snapshot?.as_of_block).toBe(110_200_000);
    expect([d.listDay, d.listFindings]).toEqual(['2026-11-10', [`missing:${ADBE}`]]);
    expect(d.minterExceptions.rows).toEqual([{ token: ADBE, tx_hash: tx(1), log_index: 3, block: 110150001, to: OUTSIDE, state: 'needs_review', opened_at: '2026-11-10T10:00:00.000Z' }]);
    expect(d.detectorBacklogFrom).toBe(110_199_000);
    expect(d.latestWeek).toBeNull();
  });

  it('rows read stay bounded when the detectors lag: a backlog of 1,000 dirty rows is not read in full', async () => {
    await applySchema(env.DB);
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')").bind(ADBE).run();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO ingest_dirty (token_id, from_block, to_block) SELECT 1, 110000000 + i * 10, 110000009 + i * 10 FROM n`
    ).run();
    const { proxy, counts } = budgetDb(env.DB);
    const d = await readComparisonData(proxy);
    expect(d.detectorBacklogFrom).toBe(110_000_010);
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(DETECTOR_BACKLOG_SCAN + 50);
  });

  it('an empty database reads as nothing yet, not an error', async () => {
    await applySchema(env.DB);
    const d = await readComparisonData(env.DB);
    expect(d).toEqual({ snapshot: null, listDay: null, listFindings: [], minterExceptions: { rows: [], capped: false }, detectorBacklogFrom: null, latestWeek: null });
  });
});
