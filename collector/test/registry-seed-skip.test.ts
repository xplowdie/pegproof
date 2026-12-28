import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTickFast } from './runtick-helper.js';
import { __resetTokensSeededForTests, compiledRegistryHash } from '../src/index.js';
import { REGISTRY_HASH_KEY } from '../src/tick-constants.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/**
 * A cold isolate used to re-run `seedTokens` (one upsert per REGISTRY entry, ~196 statements,
 * rewriting every token row) on its first tick even when the compiled registry was exactly what the
 * database already held. The seed now stores a hash of the compiled registry in `collector_meta`;
 * a cold isolate whose registry hashes the same, and whose `tokens` table holds every entry, reads
 * the id map instead. A first run, a changed registry, a short `tokens` table and a database without
 * `collector_meta` all still seed, and a changed registry still opens its rebaseline incidents.
 */

const ANCHOR_NUM = 9_500_000n;
const ANCHOR_HASH = '0x' + 'seed-skip-anchor'.padEnd(64, '0');
const NOW = '2026-09-03T14:37:00.000Z';
const PAST_TS = '2026-09-03T14:27:00.000Z';
const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) await env.DB.exec(stmt);
  for (const table of [
    'events_buckets',
    'public_token_summary',
    'public_site_snapshot',
    'token_history_proof',
    'token_days',
    'public_token_series',
    'tokens',
    'cursors',
    'events',
    'balance_snapshots',
    'anomalies',
    'integrity_incidents',
    'gaps',
    'ticks',
    'alerts_outbox',
    'ingest_dirty',
    'dirty_watermarks',
    'collector_meta',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

function clients(): Clients {
  const pinned = createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: any) => {
          if (method === 'eth_getBlockByNumber' && (params[0] === 'safe' || params[0] === 'finalized')) {
            return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
          }
          throw new Error(`unmocked method (nothing due, nothing to ingest): ${method}`);
        },
      },
      { retryCount: 0 }
    ),
  });
  return { pinned, logs: pinned };
}

function testEnv(): Env {
  return { DB: env.DB, RH_RPC: 'https://unused.invalid', ALCHEMY_KEY: undefined, ANCHOR_MODE: 'alchemy-finalized', TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: undefined };
}

/** Every token seeded and freshly baselined (nothing due), the cursor at the anchor (no ingest). */
async function seedQuietDb(): Promise<Map<string, number>> {
  const ids = await seedTokens(env.DB);
  const stmts = REGISTRY.flatMap((e) => {
    const id = ids.get(e.address)!;
    return [
      env.DB
        .prepare(
          `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
           VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
        )
        .bind(id, PAST_TS, '0x' + `pre${id}`.padEnd(64, '0')),
      env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id),
    ];
  });
  await env.DB.batch(stmts);
  await env.DB
    .prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(Number(ANCHOR_NUM), ANCHOR_HASH, PAST_TS)
    .run();
  return ids;
}

/** Counts `seedTokens`' per-token upserts during `fn`. */
async function countUpserts(fn: () => Promise<unknown>): Promise<number> {
  const original = env.DB.prepare.bind(env.DB);
  let n = 0;
  (env.DB as any).prepare = (sql: string) => {
    if (sql.includes('INSERT INTO tokens')) n += 1;
    return original(sql);
  };
  try {
    await fn();
  } finally {
    (env.DB as any).prepare = original;
  }
  return n;
}

const storedHash = async () =>
  ((await env.DB.prepare('SELECT value FROM collector_meta WHERE key = ?').bind(REGISTRY_HASH_KEY).first()) as { value: string } | null)?.value ?? null;
const rebaselines = async () =>
  ((await env.DB.prepare("SELECT token_id, details FROM integrity_incidents WHERE type = 'rebaseline'").all()).results ?? []) as any[];
const statements = (note: string) => Number(note.match(/d1_statements=(\d+)/)![1]);

describe('cold-isolate registry seed', () => {
  beforeEach(async () => {
    await resetDb();
    __resetTokensSeededForTests();
  });

  it('first run (no stored hash) seeds and stores the hash; a cold isolate with the same registry then skips the rewrite', async () => {
    await seedQuietDb();
    let first!: Awaited<ReturnType<typeof runTickFast>>;
    expect(await countUpserts(async () => (first = await runTickFast(env.DB, clients(), testEnv(), NOW)))).toBe(REGISTRY.length);
    expect(first.ok).toBe(true);
    expect(await storedHash()).toBe(await compiledRegistryHash());

    __resetTokensSeededForTests(); // a new isolate
    let cold!: Awaited<ReturnType<typeof runTickFast>>;
    expect(await countUpserts(async () => (cold = await runTickFast(env.DB, clients(), testEnv(), '2026-09-03T14:47:00.000Z')))).toBe(0);
    expect(cold.ok).toBe(true);
    // The seed's ~REGISTRY.length statements are gone from the cold tick.
    expect(statements(first.note) - statements(cold.note)).toBeGreaterThanOrEqual(REGISTRY.length - 5);
    expect(await rebaselines()).toEqual([]);
  }, 60_000);

  it('a changed registry (stored hash differs) seeds again and still opens the rebaseline incident for a changed address set', async () => {
    const ids = await seedQuietDb();
    // The previous deploy's registry: a different ADBE treasury, and its hash.
    await env.DB.prepare('UPDATE tokens SET treasury_addresses = ? WHERE address = ?').bind(JSON.stringify(['0x' + 'd'.repeat(40)]), ADBE_ADDR).run();
    await env.DB.prepare('INSERT INTO collector_meta (key, value) VALUES (?, ?)').bind(REGISTRY_HASH_KEY, 'hash-of-the-previous-registry').run();

    let result!: Awaited<ReturnType<typeof runTickFast>>;
    expect(await countUpserts(async () => (result = await runTickFast(env.DB, clients(), testEnv(), NOW)))).toBe(REGISTRY.length);
    expect(result.ok).toBe(true);
    const incidents = await rebaselines();
    expect(incidents).toHaveLength(1);
    expect(incidents[0].token_id).toBe(ids.get(ADBE_ADDR));
    expect(incidents[0].details).toMatch(/ticker=ADBE/);
    expect(await storedHash()).toBe(await compiledRegistryHash());
  }, 60_000);

  it('a matching hash with a short tokens table still seeds', async () => {
    await seedQuietDb();
    await env.DB.prepare('INSERT INTO collector_meta (key, value) VALUES (?, ?)').bind(REGISTRY_HASH_KEY, await compiledRegistryHash()).run();
    // One registry token missing from the table (as after a partial restore).
    const victim = REGISTRY[REGISTRY.length - 1].address;
    const victimId = ((await env.DB.prepare('SELECT id FROM tokens WHERE address = ?').bind(victim).first()) as { id: number }).id;
    await env.DB.prepare('DELETE FROM balance_snapshots WHERE token_id = ?').bind(victimId).run();
    await env.DB.prepare('DELETE FROM tokens WHERE id = ?').bind(victimId).run();

    expect(await countUpserts(() => runTickFast(env.DB, clients(), testEnv(), NOW))).toBe(REGISTRY.length);
    expect(((await env.DB.prepare('SELECT COUNT(*) AS n FROM tokens').first()) as { n: number }).n).toBe(REGISTRY.length);
  }, 60_000);

  it('without the collector_meta table the seed runs as before (fail open)', async () => {
    await seedQuietDb();
    await env.DB.exec('DROP TABLE collector_meta');
    let result!: Awaited<ReturnType<typeof runTickFast>>;
    expect(await countUpserts(async () => (result = await runTickFast(env.DB, clients(), testEnv(), NOW)))).toBe(REGISTRY.length);
    expect(result.ok).toBe(true);
    __resetTokensSeededForTests();
    expect(await countUpserts(async () => (result = await runTickFast(env.DB, clients(), testEnv(), '2026-09-03T14:47:00.000Z')))).toBe(REGISTRY.length);
    expect(result.ok).toBe(true);
  }, 60_000);

  it('the hash covers every seeded column: the same registry hashes the same, any edit changes it', async () => {
    const a = await compiledRegistryHash();
    expect(await compiledRegistryHash()).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    const [first, ...rest] = REGISTRY;
    const edits = [
      { ...first, address: first.address.replace(/.$/, (c) => (c === '0' ? '1' : '0')) },
      { ...first, ticker: first.ticker + 'X' },
      { ...first, decimals: first.decimals + 1 },
      { ...first, emission: first.emission === 'treasury' ? 'unknown' : 'treasury' },
      { ...first, treasuries: [...first.treasuries, '0x' + 'e'.repeat(40)] },
      { ...first, redemptions: [...first.redemptions, '0x' + 'f'.repeat(40)] },
    ];
    for (const edited of edits) expect(await compiledRegistryHash([edited, ...rest] as typeof REGISTRY)).not.toBe(a);
    expect(await compiledRegistryHash(rest as typeof REGISTRY)).not.toBe(a); // an entry removed
  });
});
