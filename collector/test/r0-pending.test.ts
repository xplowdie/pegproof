import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTickFast } from './runtick-helper.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/**
 * R0 pending queue: a snapshot owes one supply-vs-ledger reconciliation (`tokens.r0_pending_block`),
 * and the detector loop must pay it on whichever later tick the ledger cursor first covers the
 * snapshot's block, even for a token with no new events and no new snapshot. These tests drive the
 * real `runTick` from the state a previous tick leaves behind (a token snapshotted at a block the
 * ledger had not reached yet), with every other registry token pre-seeded as freshly baselined so
 * nothing else is due.
 */

const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const ABCL_ADDR = '0x3139d77ace0cbaa5bdfd38bd1f1911a794af0b0e';
const ANCHOR_NUM = 2_000_100n;
const CURSOR_SEED = 2_000_095n;
const NOW = '2026-09-02T14:37:00.000Z'; // off-hour: no token is due for a snapshot
const PAST_TS = '2026-09-02T14:27:00.000Z';
const ANCHOR_HASH = '0x' + 'anchor2000100'.padEnd(64, '0');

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
  return {
    DB: env.DB,
    RH_RPC: 'https://unused.invalid',
    ALCHEMY_KEY: undefined,
    ANCHOR_MODE: 'alchemy-finalized',
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_CHAT_ID: undefined,
  };
}

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) await env.DB.exec(stmt);
  for (const table of ['token_history_proof', 'token_days', 'public_token_series', 'tokens', 'cursors', 'events', 'balance_snapshots', 'anomalies', 'integrity_incidents', 'gaps', 'ticks', 'alerts_outbox', 'ingest_dirty', 'dirty_watermarks']) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

function snapInsert(tokenId: number, block: number, supply: string, baseline: number) {
  return env.DB
    .prepare(
      `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
       VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, 1)`
    )
    .bind(tokenId, PAST_TS, block, '0x' + `snap${block}`.padEnd(64, '0'), supply, baseline);
}

/** Every registry token gets a recent baseline at block 1 (so nothing is due). ADBE and ABCL then
 * get a second, non-baseline snapshot at the given block with a supply jump no ledger event
 * explains (an R0(b) divergence once reconciled), and r0_pending_block set to that block, which is
 * the state a tick leaves behind when it snapshots a token the ledger has not reached yet. */
async function seedPending(adbeBlock: number, abclBlock: number): Promise<{ adbeId: number; abclId: number }> {
  const ids = await seedTokens(env.DB);
  const statements: D1PreparedStatement[] = [];
  for (const e of REGISTRY) {
    const id = ids.get(e.address)!;
    statements.push(snapInsert(id, 1, '0', 1));
    statements.push(env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id));
  }
  const adbeId = ids.get(ADBE_ADDR)!;
  const abclId = ids.get(ABCL_ADDR)!;
  statements.push(snapInsert(adbeId, adbeBlock, '1000', 0));
  statements.push(env.DB.prepare('UPDATE tokens SET r0_pending_block = ? WHERE id = ?').bind(adbeBlock, adbeId));
  statements.push(snapInsert(abclId, abclBlock, '1000', 0));
  statements.push(env.DB.prepare('UPDATE tokens SET r0_pending_block = ? WHERE id = ?').bind(abclBlock, abclId));
  await env.DB.batch(statements);
  return { adbeId, abclId };
}

async function pendingOf(id: number): Promise<number | null> {
  const row = (await env.DB.prepare('SELECT r0_pending_block AS p FROM tokens WHERE id = ?').bind(id).first()) as { p: number | null };
  return row.p;
}

async function r0bIncidents(id: number): Promise<number> {
  const row = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM integrity_incidents WHERE token_id = ? AND type = 'r0b_divergence'`).bind(id).first()) as { n: number };
  return row.n;
}

describe('R0 pending queue (runTick)', () => {
  beforeEach(async () => {
    await resetDb();
    await env.DB
      .prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
      .bind(Number(CURSOR_SEED), '0x' + 'cursor'.padEnd(64, '0'), PAST_TS)
      .run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a quiet token whose R0 was deferred is reconciled on a later tick with no new events and no new snapshot', async () => {
    // Snapshot at 2,000,100 was taken while the ledger cursor was still at 2,000,095 (R0 deferred).
    const { adbeId } = await seedPending(2_000_100, 2_000_100);
    expect(await pendingOf(adbeId)).toBe(2_000_100);

    // This tick's ingest brings the cursor to the anchor (2,000,100); ADBE has no events and no
    // snapshot this tick, so before the pending queue it was never looked at again.
    const result = await runTickFast(env.DB, buildClients(), testEnv(), NOW);
    expect(result.ok).toBe(true);

    expect(await pendingOf(adbeId)).toBeNull();
    expect(await r0bIncidents(adbeId)).toBe(1); // the unexplained supply jump is now caught
    expect(result.note).toMatch(/detectors ran for 2 token/);
  }, 60_000);

  it('a pending block the ledger does not cover yet stays pending (R0 would only defer)', async () => {
    const { adbeId } = await seedPending(2_000_200, 2_000_200); // beyond the 2,000,100 anchor/cursor
    await runTickFast(env.DB, buildClients(), testEnv(), NOW);
    expect(await pendingOf(adbeId)).toBe(2_000_200);
    expect(await r0bIncidents(adbeId)).toBe(0);
  }, 60_000);

  it('budget stop: the unreached pending token keeps r0_pending_block and is reconciled on the next tick', async () => {
    const { adbeId, abclId } = await seedPending(2_000_050, 2_000_060); // ADBE is older, so first
    // Push the wall clock past the loop budget as soon as the first token's R0 starts, so the
    // guard fires before the second token.
    const realNow = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    const realPrepare = env.DB.prepare.bind(env.DB);
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('ORDER BY block DESC, id DESC LIMIT 2')) offset = 50_000;
            return realPrepare(sql);
          };
        }
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as D1Database;

    const first = await runTickFast(db, buildClients(), testEnv(), NOW);
    expect(first.note).toMatch(/budget exhausted/);
    expect(await pendingOf(adbeId)).toBeNull();
    expect(await pendingOf(abclId)).toBe(2_000_060);
    expect(first.note).toMatch(/r0 pending backlog 1/);

    offset = 0;
    vi.restoreAllMocks();
    await runTickFast(env.DB, buildClients(), testEnv(), '2026-09-02T14:38:00.000Z');
    expect(await pendingOf(abclId)).toBeNull();
    expect(await r0bIncidents(abclId)).toBe(1);
  }, 60_000);

  it('does not clobber a newer pending block written while the loop runs', async () => {
    const { adbeId, abclId } = await seedPending(2_000_100, 2_000_100);
    // A later snapshot lands mid-loop (block 2,000,200, beyond the cursor) and bumps the pending
    // block of both candidates after their candidate query already ran.
    const realPrepare = env.DB.prepare.bind(env.DB);
    let bumped: Promise<unknown> | null = null;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (bumped === null && sql.includes('ORDER BY block DESC, id DESC LIMIT 2')) {
              bumped = realPrepare('UPDATE tokens SET r0_pending_block = 2000200 WHERE id IN (?, ?)').bind(adbeId, abclId).run();
            }
            return realPrepare(sql);
          };
        }
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as D1Database;

    await runTickFast(db, buildClients(), testEnv(), NOW);
    await bumped;
    expect(await pendingOf(adbeId)).toBe(2_000_200);
    expect(await pendingOf(abclId)).toBe(2_000_200);
  }, 60_000);
});
