import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTickFast } from './runtick-helper.js';
import { acquireDetectorLock, releaseDetectorLock, DETECTOR_LOCK_NAME, DETECTOR_LOCK_TTL_MS } from '../src/detector-lock.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/**
 * The detector section of a tick (step 6: dirty-queue selection, watermark, detector loop) runs under
 * a lease row in `collector_leases`, so a relay-triggered tick that starts while the cron tick's
 * detectors are still running skips its own detector section instead of running R0 a second time on
 * the same tokens. The lease expires (DETECTOR_LOCK_TTL_MS), so a crashed tick cannot hold it for
 * long, and a database without the table yet behaves as before (fail open).
 */

const ANCHOR_NUM = 2_000_100n;
const CURSOR_SEED = 2_000_095n;
const NOW = '2026-09-02T14:37:00.000Z';
const PAST_TS = '2026-09-02T14:27:00.000Z';
const ANCHOR_HASH = '0x' + 'anchor2000100'.padEnd(64, '0');
const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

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
    'collector_leases',
    'tokens',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

function buildClients(): Clients {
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

/** Every token freshly baselined (nothing due); ADBE owes an R0 pass over an unexplained supply jump. */
async function seedPendingAdbe(): Promise<number> {
  await env.DB
    .prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(Number(CURSOR_SEED), '0x' + 'cursor'.padEnd(64, '0'), PAST_TS)
    .run();
  const ids = await seedTokens(env.DB);
  const snap = (id: number, block: number, supply: string, baseline: number) =>
    env.DB
      .prepare(
        `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
         VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, 1)`
      )
      .bind(id, PAST_TS, block, '0x' + `snap${block}`.padEnd(64, '0'), supply, baseline);
  const stmts: D1PreparedStatement[] = [];
  for (const e of REGISTRY) {
    const id = ids.get(e.address)!;
    stmts.push(snap(id, 1, '0', 1));
    stmts.push(env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id));
  }
  const adbeId = ids.get(ADBE_ADDR)!;
  stmts.push(snap(adbeId, 2_000_090, '1000', 0));
  stmts.push(env.DB.prepare('UPDATE tokens SET r0_pending_block = 2000090 WHERE id = ?').bind(adbeId));
  for (let i = 0; i < stmts.length; i += 200) await env.DB.batch(stmts.slice(i, i + 200));
  return adbeId;
}

const pendingOf = async (id: number) =>
  ((await env.DB.prepare('SELECT r0_pending_block AS p FROM tokens WHERE id = ?').bind(id).first()) as { p: number | null }).p;
const incidents = async (id: number) =>
  ((await env.DB.prepare('SELECT COUNT(*) AS n FROM integrity_incidents WHERE token_id = ?').bind(id).first()) as { n: number }).n;
const leaseRows = async () => ((await env.DB.prepare('SELECT name, holder, expires_at FROM collector_leases').all()).results ?? []) as any[];

describe('detector lock (lease)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('one holder at a time; a release frees it', async () => {
    const t = 1_000_000;
    expect(await acquireDetectorLock(env.DB, 'a', t)).toEqual({ kind: 'acquired' });
    expect(await acquireDetectorLock(env.DB, 'b', t + 1)).toEqual({ kind: 'held' });
    expect(await acquireDetectorLock(env.DB, 'a', t + 2)).toEqual({ kind: 'held' }); // not re-entrant
    await releaseDetectorLock(env.DB, 'b'); // not the holder: no effect
    expect(await acquireDetectorLock(env.DB, 'b', t + 3)).toEqual({ kind: 'held' });
    await releaseDetectorLock(env.DB, 'a');
    expect(await leaseRows()).toEqual([]);
    expect(await acquireDetectorLock(env.DB, 'b', t + 4)).toEqual({ kind: 'acquired' });
  });

  it('concurrent acquires: exactly one wins', async () => {
    const outcomes = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((h) => acquireDetectorLock(env.DB, h, 5_000_000)));
    expect(outcomes.filter((o) => o.kind === 'acquired')).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === 'held')).toHaveLength(4);
    expect(await leaseRows()).toHaveLength(1);
  });

  it('an expired lease (a crashed tick) is taken over', async () => {
    const t = 1_000_000;
    expect((await acquireDetectorLock(env.DB, 'crashed', t)).kind).toBe('acquired');
    expect((await acquireDetectorLock(env.DB, 'next', t + DETECTOR_LOCK_TTL_MS - 1)).kind).toBe('held');
    expect((await acquireDetectorLock(env.DB, 'next', t + DETECTOR_LOCK_TTL_MS)).kind).toBe('acquired');
    expect(await leaseRows()).toEqual([{ name: DETECTOR_LOCK_NAME, holder: 'next', expires_at: t + 2 * DETECTOR_LOCK_TTL_MS }]);
    await releaseDetectorLock(env.DB, 'crashed'); // the old holder's late release must not free the new lease
    expect(await leaseRows()).toHaveLength(1);
  });

  it('a missing table fails open: unavailable, never a throw', async () => {
    await env.DB.exec('DROP TABLE collector_leases');
    const outcome = await acquireDetectorLock(env.DB, 'a', 1);
    expect(outcome.kind).toBe('unavailable');
    await expect(releaseDetectorLock(env.DB, 'a')).resolves.toBeUndefined();
  });
});

describe('runTick under the detector lock', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a tick that finds the detector section running skips it; the work waits for the next tick', async () => {
    const adbeId = await seedPendingAdbe();
    await env.DB
      .prepare('INSERT INTO collector_leases (name, holder, expires_at) VALUES (?, ?, ?)')
      .bind(DETECTOR_LOCK_NAME, 'cron tick', Date.now() + DETECTOR_LOCK_TTL_MS)
      .run();

    const skipped = await runTickFast(env.DB, buildClients(), testEnv(), NOW);
    expect(skipped.ok).toBe(true);
    expect(skipped.note).toMatch(/detectors and materialize skipped: another tick holds the detector lock/);
    expect(skipped.note).not.toMatch(/detectors ran for/);
    expect(skipped.note).not.toMatch(/materialize buckets=/); // materialize shares the lock
    expect(await pendingOf(adbeId)).toBe(2_000_090);
    expect(await incidents(adbeId)).toBe(0);
    expect(((await env.DB.prepare('SELECT COUNT(*) AS n FROM public_site_snapshot').first()) as any).n).toBe(0);
    expect(await leaseRows()).toEqual([expect.objectContaining({ holder: 'cron tick' })]); // untouched

    // The holder finishes (or its lease expires): the next tick does the work and releases.
    await env.DB.prepare('UPDATE collector_leases SET expires_at = ?').bind(Date.now() - 1).run();
    const next = await runTickFast(env.DB, buildClients(), testEnv(), '2026-09-02T14:47:00.000Z');
    expect(next.note).toMatch(/detectors ran for 1 token/);
    expect(next.note).toMatch(/materialize buckets=/);
    expect(await pendingOf(adbeId)).toBeNull();
    expect(await incidents(adbeId)).toBe(1);
    expect(await leaseRows()).toEqual([]);
  }, 60_000);

  it('a normal tick takes the lock and leaves it released', async () => {
    const adbeId = await seedPendingAdbe();
    const result = await runTickFast(env.DB, buildClients(), testEnv(), NOW);
    expect(result.note).toMatch(/detectors ran for 1 token/);
    expect(result.note).not.toMatch(/detector lock/);
    expect(await pendingOf(adbeId)).toBeNull();
    expect(await leaseRows()).toEqual([]);
  }, 60_000);

  it('without the collector_leases table the tick runs its detectors as before and says so', async () => {
    const adbeId = await seedPendingAdbe();
    await env.DB.exec('DROP TABLE collector_leases');
    const result = await runTickFast(env.DB, buildClients(), testEnv(), NOW);
    expect(result.ok).toBe(true);
    expect(result.note).toMatch(/detector lock unavailable/);
    expect(result.note).toMatch(/detectors ran for 1 token/);
    expect(await pendingOf(adbeId)).toBeNull();
    expect(await incidents(adbeId)).toBe(1);
  }, 60_000);
});
