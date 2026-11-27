import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTickFast } from './runtick-helper.js';
import { runDetectorLoop, composeTickAlerts, __resetTokensSeededForTests, type DetectorLoopInput, type TokenMeta } from '../src/index.js';

/** The loop input plus the dirty_deferred rows the fixture seeds before the run. */
type FixtureInput = DetectorLoopInput & { deferredByToken: Map<number, { from: number; to: number }> };
import { runR0 } from '../src/detect-r0.js';
import { runRules, type RuleEventInput, type RuleSnapshotInput, type RuleTokenMeta } from '../src/detect-rules.js';
import { classify } from '../src/ingest.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/**
 * The batched detector loop (`runDetectorLoop`: one latest-2-snapshots read per <=100 tokens, the R0
 * window event reads as one `db.batch()`, the pair passed to R0, the rules' latest snapshot and R4)
 * must detect exactly what the per-token loop it replaced detected. `referenceLoop` below is that
 * per-token loop, copied from index.ts before the change: R0 and R4 load their own pair, the latest
 * snapshot is read once more for the rules, and the R0 clear is issued for every token R0 did not
 * defer. Both run against identically seeded databases built from a seeded RNG; the incidents,
 * anomalies, alerts queued and r0_pending state they leave must be identical.
 */

const NOW = '2026-09-02T14:37:00.000Z';
const PAST_TS = '2026-09-02T14:27:00.000Z';
const CURSOR = 500_000;
const ZERO = '0x0000000000000000000000000000000000000000';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) await env.DB.exec(stmt);
  for (const table of [
    'token_history_proof',
    'token_days',
    'public_token_series',
    'public_token_summary',
    'events_buckets',
    'dirty_deferred',
    'ingest_dirty',
    'dirty_watermarks',
    'events',
    'balance_snapshots',
    'anomalies',
    'integrity_incidents',
    'gaps',
    'ticks',
    'alerts_outbox',
    'cursors',
    'collector_meta', // every runTick below pays the same cold-isolate seed
    'tokens',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

/** mulberry32: small, deterministic, good enough to vary fixtures. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tokenMetaFor(ids: Map<string, number>): Map<number, TokenMeta> {
  const out = new Map<number, TokenMeta>();
  for (const e of REGISTRY) {
    const id = ids.get(e.address)!;
    out.set(id, { id, address: e.address, decimals: e.decimals, emission: e.emission, treasuries: e.treasuries, redemptions: e.redemptions });
  }
  return out;
}

const user = (n: number) => '0x' + (0xabc0000 + n).toString(16).padStart(40, '0');

/**
 * Seeds one randomized fixture and returns the detector-loop input built the way runTick builds it.
 * Per token: 0-4 snapshots (first a baseline, sometimes a mid-history or latest baseline = era
 * change, sometimes the latest two at the same block), ledger events in each window with an
 * occasional supply or treasury divergence the ledger does not explain, multipliers that are NULL,
 * constant, rising or falling, a latest block sometimes past the cursor (R0 'ledger-behind'), a
 * pending block (covered, not covered, or none), dirty membership with or without an earlier
 * deferred entry, an R1-mature mint background with a candidate whose flag depends on the latest
 * snapshot's circulating supply, and pre-existing open R0 incidents / R4 anomalies for the latest
 * window (the dedup paths).
 */
async function seedFixture(seed: number, tokenCount: number): Promise<FixtureInput> {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const ids = await seedTokens(env.DB);
  const tokenById = tokenMetaFor(ids);
  const entries = REGISTRY.slice(0, tokenCount);
  const stmts: D1PreparedStatement[] = [];
  await env.DB
    .prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(CURSOR, '0x' + 'c'.repeat(64), PAST_TS)
    .run();

  const dirty: number[] = [];
  const workingRangeByToken = new Map<number, { from: number; to: number }>();
  const deferredByToken = new Map<number, { from: number; to: number }>();
  let txn = 0;

  for (let t = 0; t < entries.length; t++) {
    const e = entries[t];
    const id = ids.get(e.address)!;
    const unit = 10n ** BigInt(e.decimals);
    const treasury = e.treasuries[0] ?? null;
    const nSnaps = pick([0, 1, 2, 2, 3, 3, 4]);
    const base = 10_000 + t * 1_000;
    const blocks: number[] = [];
    for (let j = 0; j < nSnaps; j++) blocks.push(base + j * 100);
    if (nSnaps >= 2 && r() < 0.08) blocks[nSnaps - 1] = blocks[nSnaps - 2]; // latest two at the same block (id breaks the tie)
    if (nSnaps >= 2 && r() < 0.12) blocks[nSnaps - 1] = CURSOR + 1_000 + t; // beyond the cursor: ledger-behind
    // Drawn for every token, so a registry change (a token gaining a treasury) never shifts the stream.
    const trackDraw = r();
    const treasuryTracked = treasury !== null && trackDraw < 0.8;
    const multMode = pick(['null', 'const', 'up', 'down', 'down', 'latest-null']);
    const latestBaseline = r() < 0.15;
    const midBaseline = nSnaps >= 3 && r() < 0.15;

    let supply = 1_000_000n * unit;
    let treas = 400_000n * unit;
    for (let j = 0; j < nSnaps; j++) {
      if (j > 0) {
        // Ledger events in (b_{j-1}, b_j].
        const lo = blocks[j - 1];
        const hi = blocks[j];
        const nEv = hi > lo ? Math.floor(r() * 4) : 0;
        for (let k = 0; k < nEv; k++) {
          const block = lo + 1 + Math.floor(r() * Math.max(1, Math.min(hi - lo, 99)));
          const value = BigInt(1 + Math.floor(r() * 500)) * unit;
          const shape = pick(['mint-t', 'mint-u', 'burn', 't-out', 't-in', 'u-u']);
          let from = user(t * 10 + k);
          let to = user(t * 10 + k + 1);
          if (shape === 'mint-t' && treasury) [from, to] = [ZERO, treasury];
          if (shape === 'mint-u' || (shape === 'mint-t' && !treasury)) [from, to] = [ZERO, user(t)];
          if (shape === 'burn') [from, to] = [user(t), ZERO];
          if (shape === 't-out' && treasury) [from, to] = [treasury, user(t + 500)];
          if (shape === 't-in' && treasury) [from, to] = [user(t + 600), treasury];
          if (from === ZERO) supply += value;
          if (to === ZERO) supply -= value;
          if (treasury && to === treasury) treas += value;
          if (treasury && from === treasury) treas -= value;
          txn += 1;
          stmts.push(
            env.DB
              .prepare(
                'INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
              )
              .bind(id, block, '0x' + 'b'.repeat(64), `tx-${seed}-${txn}`, 0, from, to, value.toString(), classify(from, to, e.treasuries, e.redemptions))
          );
        }
        if (r() < 0.25) supply += BigInt(1 + Math.floor(r() * 9)) * unit; // unexplained supply jump
        if (j === nSnaps - 1 && r() < 0.3) supply *= 2n; // a large one, so the latest snapshot's circulating differs
        if (r() < 0.2) treas -= BigInt(1 + Math.floor(r() * 9)) * unit; // unexplained treasury drop
      }
      const isLatest = j === nSnaps - 1;
      const baseline = j === 0 || (isLatest && latestBaseline) || (midBaseline && j === 1) ? 1 : 0;
      let mult: string | null = null;
      if (multMode === 'const') mult = '1000000000000000000';
      if (multMode === 'up') mult = isLatest ? '1100000000000000000' : '1000000000000000000';
      if (multMode === 'down') mult = isLatest ? '900000000000000000' : '1000000000000000000';
      if (multMode === 'latest-null') mult = isLatest ? null : '1000000000000000000';
      stmts.push(
        env.DB
          .prepare(
            `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
          )
          .bind(id, PAST_TS, blocks[j], '0x' + `s${j}`.padEnd(64, '0'), treasuryTracked ? treas.toString() : null, supply.toString(), mult, baseline)
      );
    }

    // Pending: covered by the cursor, not yet covered, or none.
    if (nSnaps > 0) {
      const p = r();
      const pending = p < 0.65 ? Math.min(blocks[nSnaps - 1], CURSOR) : p < 0.75 ? CURSOR + 5_000 : null;
      if (pending !== null) stmts.push(env.DB.prepare('UPDATE tokens SET r0_pending_block = ? WHERE id = ?').bind(pending, id));
    }

    // Pre-existing open R0 incident / R4 anomaly on the latest window (dedup paths).
    if (nSnaps >= 2 && r() < 0.1) {
      stmts.push(
        env.DB
          .prepare(
            `INSERT INTO integrity_incidents (token_id, opened_at, type, details, window_from_block, window_to_block) VALUES (?, ?, 'r0b_divergence', 'earlier', ?, ?)`
          )
          .bind(id, PAST_TS, blocks[nSnaps - 2], blocks[nSnaps - 1])
      );
    }
    if (nSnaps >= 2 && r() < 0.1) {
      stmts.push(
        env.DB
          .prepare(
            `INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation) VALUES (?, ?, ?, ?, 'R4', '1', 'needs_review', 'earlier')`
          )
          .bind(id, PAST_TS, blocks[nSnaps - 2], blocks[nSnaps - 1])
      );
    }

    // Dirty membership, optionally with an R1-mature mint background and a candidate mint.
    if (r() < 0.3) {
      dirty.push(id);
      const from = nSnaps > 0 ? blocks[0] : base;
      const to = base + 400;
      workingRangeByToken.set(id, { from, to });
      if (r() < 0.5) deferredByToken.set(id, { from, to });
      if (r() < 0.5) {
        for (let k = 0; k < 50; k++) {
          txn += 1;
          stmts.push(
            env.DB
              .prepare(
                'INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
              )
              .bind(id, 1 + k, '0x' + 'b'.repeat(64), `tx-${seed}-${txn}`, 0, ZERO, user(9_000 + k), (100n * unit).toString(), 'mint')
          );
        }
        txn += 1;
        // Just above or just below R1's circulating floor (0.5% of the latest snapshot's supply minus
        // treasury), so the flag depends on which snapshot the rules were handed.
        const circulating = nSnaps === 0 ? null : supply - (treasuryTracked ? treas : 0n);
        const floor = circulating === null ? 3_000n * unit : circulating / 200n;
        const candidate = r() < 0.5 ? floor + unit : floor - unit;
        stmts.push(
          env.DB
            .prepare(
              'INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )
            .bind(id, from, '0x' + 'b'.repeat(64), `tx-${seed}-${txn}`, 1, ZERO, user(8_000 + t), candidate.toString(), 'mint')
        );
      }
    }
  }
  for (let i = 0; i < stmts.length; i += 200) await env.DB.batch(stmts.slice(i, i + 200));

  const pendingRows = ((
    await env.DB
      .prepare('SELECT id FROM tokens WHERE r0_pending_block IS NOT NULL AND r0_pending_block <= ? ORDER BY r0_pending_block ASC, id ASC')
      .bind(CURSOR)
      .all()
  ).results ?? []) as { id: number }[];
  const tokensToProcessSet = new Set(dirty);
  const pendingOnly = pendingRows.map((row) => row.id).filter((id) => !tokensToProcessSet.has(id));
  return {
    nowIso: NOW,
    cursorBlock: CURSOR,
    tokenById,
    loopTokenIds: [...dirty, ...pendingOnly],
    tokensToProcessSet,
    pendingTokenIdSet: new Set(pendingRows.map((row) => row.id)),
    workingRangeByToken,
    deferredByToken,
    overBudget: () => false,
  };
}

/** The per-token detector loop as it was before batching (index.ts, step 6), budget guard omitted. */
async function referenceLoop(db: D1Database, input: FixtureInput) {
  const { loopTokenIds, tokensToProcessSet, tokenById, workingRangeByToken, deferredByToken, cursorBlock, nowIso } = input;
  const eventsByToken = new Map<number, RuleEventInput[]>();
  const activeTokenIds = new Set<number>();
  let r0Deferred = 0;
  const failedTokenIds: number[] = [];
  const clearDeferredStatements: D1PreparedStatement[] = [];
  const postLoopDeferredStatements: D1PreparedStatement[] = [];
  const clearPendingStatements: D1PreparedStatement[] = [];
  const pendingCleared = new Set<number>();
  for (const tokenId of loopTokenIds) {
    const meta = tokenById.get(tokenId);
    if (!meta) continue;
    activeTokenIds.add(tokenId);
    try {
      if (tokensToProcessSet.has(tokenId)) {
        const range = workingRangeByToken.get(tokenId)!;
        const rows =
          (
            await db
              .prepare(
                'SELECT token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind FROM events WHERE token_id = ? AND block >= ? AND block <= ?'
              )
              .bind(tokenId, range.from, range.to)
              .all<RuleEventInput>()
          ).results ?? [];
        eventsByToken.set(tokenId, rows);
      }
      const r0Result = await runR0(db, tokenId, meta.treasuries, nowIso, cursorBlock);
      if (r0Result === 'ledger-behind') {
        r0Deferred += 1;
      } else {
        clearPendingStatements.push(db.prepare('UPDATE tokens SET r0_pending_block = NULL WHERE id = ? AND r0_pending_block <= ?').bind(tokenId, cursorBlock));
        pendingCleared.add(tokenId);
      }
      const latestSnap = await db
        .prepare('SELECT block, treasury_balance, total_supply FROM balance_snapshots WHERE token_id = ? ORDER BY block DESC, id DESC LIMIT 1')
        .bind(tokenId)
        .first<RuleSnapshotInput>();
      const tokenMeta: RuleTokenMeta = { decimals: meta.decimals, emission: meta.emission, treasuries: meta.treasuries, redemptions: meta.redemptions };
      await runRules(db, tokenId, eventsByToken.get(tokenId) ?? [], latestSnap ?? null, tokenMeta, nowIso);
      if (tokensToProcessSet.has(tokenId) && deferredByToken.has(tokenId)) {
        clearDeferredStatements.push(db.prepare('DELETE FROM dirty_deferred WHERE token_id = ?').bind(tokenId));
      }
    } catch {
      failedTokenIds.push(tokenId);
      if (tokensToProcessSet.has(tokenId)) {
        const range = workingRangeByToken.get(tokenId)!;
        postLoopDeferredStatements.push(
          db
            .prepare(
              `INSERT INTO dirty_deferred (token_id, from_block, to_block) VALUES (?, ?, ?)
                 ON CONFLICT(token_id) DO UPDATE SET from_block = excluded.from_block, to_block = excluded.to_block`
            )
            .bind(tokenId, range.from, range.to)
        );
      }
    }
  }
  const followUp = [...clearDeferredStatements, ...clearPendingStatements, ...postLoopDeferredStatements];
  if (followUp.length > 0) await db.batch(followUp);
  return { activeTokenIds, r0Deferred, budgetStopped: false, failedTokenIds, pendingCleared };
}

/** Seeds the dirty_deferred rows the fixture's input says exist (runTick's capture phase wrote them). */
async function seedDeferred(input: FixtureInput) {
  const stmts = [...input.deferredByToken].map(([id, rg]) =>
    env.DB.prepare('INSERT INTO dirty_deferred (token_id, from_block, to_block) VALUES (?, ?, ?)').bind(id, rg.from, rg.to)
  );
  if (stmts.length > 0) await env.DB.batch(stmts);
}

async function outputs() {
  await composeTickAlerts(env.DB, NOW);
  const all = async (sql: string) => (await env.DB.prepare(sql).all()).results ?? [];
  return {
    incidents: await all('SELECT token_id, opened_at, type, details, resolved, window_from_block, window_to_block FROM integrity_incidents ORDER BY id'),
    anomalies: await all(
      'SELECT token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation, trigger_tx_hash, trigger_log_index FROM anomalies ORDER BY id'
    ),
    alerts: await all('SELECT ts, severity, message, delivered, alert_type, token_id FROM alerts_outbox ORDER BY id'),
    pending: await all('SELECT id, r0_pending_block FROM tokens ORDER BY id'),
    deferred: await all('SELECT token_id, from_block, to_block FROM dirty_deferred ORDER BY token_id'),
  };
}

/** Counts `.prepare()` calls, the same measure as runTick's `d1_statements`. */
function counting(db: D1Database): { db: D1Database; count: () => number } {
  let n = 0;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'prepare') {
        return (sql: string) => {
          n += 1;
          return target.prepare(sql);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: wrapped, count: () => n };
}

describe('batched detector loop ≡ per-token loop', () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const seed of [1, 7, 13, 1234]) {
    it(`seed ${seed}: identical incidents, anomalies, alerts, r0_pending and deferred state`, async () => {
      const inputOld = await seedFixture(seed, 60);
      await seedDeferred(inputOld);
      const old = counting(env.DB);
      const resultOld = await referenceLoop(old.db, inputOld);
      const before = await outputs();

      await resetDb();
      const inputNew = await seedFixture(seed, 60);
      await seedDeferred(inputNew);
      expect(inputNew.loopTokenIds).toEqual(inputOld.loopTokenIds);
      const warn = vi.spyOn(console, 'warn');
      const neu = counting(env.DB);
      const resultNew = await runDetectorLoop(neu.db, inputNew);
      const after = await outputs();
      // The batched reads really ran (no fallback to per-token reads) and cost less.
      expect(warn).not.toHaveBeenCalled();
      expect(neu.count()).toBeLessThan(old.count());

      // The fixture is not trivial: it must exercise R0 incidents, a multiplier change under an R0 divergence, R4 and
      // a ledger-behind deferral.
      expect(before.incidents.length).toBeGreaterThan(0);
      expect(before.incidents.some((i: any) => String(i.details).includes('ui_multiplier='))).toBe(true);
      expect(before.anomalies.some((a: any) => a.rule === 'R4-info')).toBe(false);
      expect(before.anomalies.some((a: any) => a.rule === 'R4' && a.explanation !== 'earlier')).toBe(true);
      expect(resultOld.r0Deferred).toBeGreaterThan(0);
      expect(before.anomalies.some((a: any) => a.rule === 'R1')).toBe(true);

      expect(after).toEqual(before);
      expect([...resultNew.activeTokenIds]).toEqual([...resultOld.activeTokenIds]);
      expect(resultNew.r0Deferred).toBe(resultOld.r0Deferred);
      expect(resultNew.failedTokenIds).toEqual(resultOld.failedTokenIds);
      expect([...resultNew.pendingCleared].sort()).toEqual([...resultOld.pendingCleared].sort());
      expect(resultNew.budgetStopped).toBe(false);
    }, 120_000);
  }

  // A failed bulk read falls back to the per-token reads and detects the same.
  for (const failure of ['snapshot read', 'event batch'] as const) {
    it(`a failed ${failure} falls back per token with identical outputs`, async () => {
      const inputOld = await seedFixture(7, 40);
      await seedDeferred(inputOld);
      await referenceLoop(env.DB, inputOld);
      const before = await outputs();

      await resetDb();
      const inputNew = await seedFixture(7, 40);
      await seedDeferred(inputNew);
      let batchCalls = 0;
      const failing = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (failure === 'snapshot read' && sql.includes('JOIN balance_snapshots')) throw new Error('simulated snapshot read failure');
              return target.prepare(sql);
            };
          }
          if (prop === 'batch') {
            return (stmts: D1PreparedStatement[]) => {
              batchCalls += 1;
              if (failure === 'event batch' && batchCalls === 1) return Promise.reject(new Error('simulated event batch failure'));
              return target.batch(stmts);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1Database;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await runDetectorLoop(failing, inputNew);
      expect(warn).toHaveBeenCalled();
      expect(result.failedTokenIds).toEqual([]);
      expect(await outputs()).toEqual(before);
    }, 120_000);
  }
});

describe('batched detector loop statement count', () => {
  beforeEach(async () => {
    await resetDb();
  });

  /** N pending-only tokens, each with a clean two-snapshot pair (no divergence, constant multiplier). */
  async function seedPendingOnly(n: number): Promise<FixtureInput> {
    const ids = await seedTokens(env.DB);
    const tokenById = tokenMetaFor(ids);
    const chosen = REGISTRY.slice(0, n).map((e) => ids.get(e.address)!);
    const stmts: D1PreparedStatement[] = [];
    for (const id of chosen) {
      for (const [block, baseline] of [
        [1_000, 1],
        [2_000, 0],
      ] as const) {
        stmts.push(
          env.DB
            .prepare(
              `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
               VALUES (?, ?, ?, ?, NULL, '1000', '1000000000000000000', ?, 1)`
            )
            .bind(id, PAST_TS, block, '0x' + `s${block}`.padEnd(64, '0'), baseline)
        );
      }
      stmts.push(env.DB.prepare('UPDATE tokens SET r0_pending_block = 2000 WHERE id = ?').bind(id));
    }
    await env.DB.batch(stmts);
    return {
      nowIso: NOW,
      cursorBlock: CURSOR,
      tokenById,
      loopTokenIds: chosen,
      tokensToProcessSet: new Set(),
      pendingTokenIdSet: new Set(chosen),
      workingRangeByToken: new Map(),
      deferredByToken: new Map(),
      overBudget: () => false,
    };
  }

  for (const n of [10, 60, 150]) {
    it(`a pending-only loop over N=${n} tokens uses at most 2N + ceil(N/100) statements (was 5N)`, async () => {
      const input = await seedPendingOnly(n);
      const { db, count } = counting(env.DB);
      await runDetectorLoop(db, input);
      // Per token: its R0 window event read (one db.batch per <=100 tokens) and its r0_pending clear.
      // Per <=100 tokens: one latest-2-snapshots read.
      expect(count()).toBeLessThanOrEqual(2 * n + Math.ceil(n / 100));
      expect(((await env.DB.prepare('SELECT COUNT(*) AS c FROM tokens WHERE r0_pending_block IS NOT NULL').first()) as any).c).toBe(0);

      await resetDb();
      const inputOld = await seedPendingOnly(n);
      const old = counting(env.DB);
      await referenceLoop(old.db, inputOld);
      expect(old.count()).toBe(5 * n); // the per-token loop it replaced, for the record
    }, 120_000);
  }
});

/** runTick-level: the whole tick's d1_statements grows by at most 2 per extra pending-only token. */
describe('pending-only tick statement count (runTick)', () => {
  const ANCHOR_NUM = 2_000_100n;
  const ANCHOR_HASH = '0x' + 'anchor2000100'.padEnd(64, '0');

  function clients(): Clients {
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              if (params[0] === 'safe') return { number: numberToHex(ANCHOR_NUM - 10n), hash: '0x' + 'safe'.padEnd(64, '0') };
              if (params[0] === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
            }
            throw new Error(`pinned client should not be called for ${method}: nothing is due`);
          },
        },
        { retryCount: 0 }
      ),
    });
    const logs = createPublicClient({
      transport: custom({
        request: async ({ method }: any) => {
          if (method === 'eth_getLogs') return [];
          throw new Error(`unmocked method on logs client: ${method}`);
        },
      }),
    });
    return { pinned, logs };
  }

  function testEnv(): Env {
    return { DB: env.DB, RH_RPC: 'https://unused.invalid', ALCHEMY_KEY: undefined, ANCHOR_MODE: 'alchemy-finalized', TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: undefined };
  }

  async function tickStatements(n: number): Promise<number> {
    await resetDb();
    __resetTokensSeededForTests(); // every run pays the same seed cost
    await env.DB
      .prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
      .bind(Number(ANCHOR_NUM) - 5, '0x' + 'cursor'.padEnd(64, '0'), PAST_TS)
      .run();
    const ids = await seedTokens(env.DB);
    const stmts: D1PreparedStatement[] = [];
    REGISTRY.forEach((e, i) => {
      const id = ids.get(e.address)!;
      stmts.push(
        env.DB
          .prepare(
            `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
             VALUES (?, ?, 1, ?, NULL, '1000', NULL, 1, 1)`
          )
          .bind(id, PAST_TS, '0x' + 'base'.padEnd(64, '0'))
      );
      stmts.push(env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id));
      if (i < n) {
        stmts.push(
          env.DB
            .prepare(
              `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
               VALUES (?, ?, 2000090, ?, NULL, '1000', NULL, 0, 1)`
            )
            .bind(id, PAST_TS, '0x' + 'snap'.padEnd(64, '0'))
        );
        stmts.push(env.DB.prepare('UPDATE tokens SET r0_pending_block = 2000090 WHERE id = ?').bind(id));
      }
    });
    for (let i = 0; i < stmts.length; i += 200) await env.DB.batch(stmts.slice(i, i + 200));
    const result = await runTickFast(env.DB, clients(), testEnv(), NOW);
    expect(result.ok).toBe(true);
    expect(result.note).toMatch(new RegExp(`pending=${n}\\)`));
    expect(result.note).not.toMatch(/budget exhausted/);
    return Number(result.note.match(/d1_statements=(\d+)/)![1]);
  }

  it('N=5 vs N=45 pending-only tokens: at most 2 statements per extra token', async () => {
    const s5 = await tickStatements(5);
    const s45 = await tickStatements(45);
    console.log(`pending-only tick d1_statements: N=5 -> ${s5}, N=45 -> ${s45}, per extra token ${(s45 - s5) / 40}`);
    expect(s45 - s5).toBeLessThanOrEqual(2 * 40);
  }, 180_000);
});
