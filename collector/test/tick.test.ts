import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, encodeFunctionData, parseAbi, padHex, toHex, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTick, shouldSkipMaterialize } from '../src/index.js';
import { PRE_MATERIALIZE_MAX_D1_STATEMENTS, RELAY_DELEGATED_MAX_LAG_BLOCKS } from '../src/tick-constants.js';
import { runTickFast, NO_SLEEP } from './runtick-helper.js';
import { PINNED_READ_STAGGER_PAUSE_MS } from '../src/snapshots.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import { TRANSFER_TOPIC } from '../src/ingest.js';
import { MULTIPLIER_SELECTOR } from '../src/env.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/** Pure rule of the step 6b budget check: a plain function of a statement count, so no DB or chain mock. */
describe('shouldSkipMaterialize (pure rule, step 6b budget check)', () => {
  it('below the ceiling does not skip', () => {
    expect(shouldSkipMaterialize(PRE_MATERIALIZE_MAX_D1_STATEMENTS - 1)).toBe(false);
  });

  it('exactly at the ceiling skips (>=, not >)', () => {
    expect(shouldSkipMaterialize(PRE_MATERIALIZE_MAX_D1_STATEMENTS)).toBe(true);
  });

  it('one over the ceiling skips', () => {
    expect(shouldSkipMaterialize(PRE_MATERIALIZE_MAX_D1_STATEMENTS + 1)).toBe(true);
  });
});

/**
 * End-to-end `runTick` pass against mocked chain clients (`custom()` transports on `pub` and `pinned`) and the
 * real D1 binding, using the real 192-token REGISTRY. Scripted data: ADBE (treasury emission: a mint into the
 * treasury, then an issue to a user) and ABCL (one plain transfer between two users).
 *
 * The treasury_balance mock returns the same value for every balanceOf call, and readTreasuryBalance sums one
 * call per known treasury address, so the expectation is that value times the token's live treasury count
 * (`treasuryBalanceExpectation`), never a hardcoded total.
 * Event values are far below R1's 1-token floor so the detector layer stays clean; this test is about
 * orchestration, not detector edge cases.
 *
 * The other 190 tokens get a pre-seeded baseline in one db.batch() so takeSnapshots skips them on this
 * off-hour tick and only ADBE/ABCL are due. With an empty balance_snapshots every token is due, and the
 * ~400-500 extra sequential D1 round trips disconnect the sandboxed pool-workers session after ~12-15s.
 */

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const ADBE_TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
const ABCL_ADDR = '0x3139d77ace0cbaa5bdfd38bd1f1911a794af0b0e';
const USER_A = '0x1111111111111111111111111111111111111a11';
const USER_B = '0x2222222222222222222222222222222222222a22';
const USER_C = '0x3333333333333333333333333333333333333a33';

const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });
const totalSupplySelector = encodeFunctionData({ abi: erc20, functionName: 'totalSupply' }).slice(0, 10).toLowerCase();
const BALANCE_OF_SELECTOR = encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [ZERO_ADDR as `0x${string}`] })
  .slice(0, 10)
  .toLowerCase();
void MULTIPLIER_SELECTOR; // referenced for documentation parity with other tests' selector derivations

const ANCHOR_NUM = 2_000_100n;
const CURSOR_SEED = 2_000_095n; // 5 blocks behind anchor — small, single-chunk ingest range
const NOW_OFF_HOUR = '2026-09-02T14:37:00.000Z';
// The due-gate is per-token snapshot age (HOURLY_STALE_MS=55min), so the pre-seed must be recent.
const PAST_TS = '2026-09-02T14:27:00.000Z'; // 10 minutes before NOW_OFF_HOUR

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}
function addrTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}
function valueData(v: bigint): string {
  return '0x' + v.toString(16).padStart(64, '0');
}

/** Expected treasury_balance for a mocked token: the per-address mock value times the number of treasury
 * addresses in the token's live registry entry. */
function treasuryBalanceExpectation(addr: string, perAddressMockValue: bigint): string {
  const entry = REGISTRY.find((e) => e.address === addr);
  if (!entry) throw new Error(`treasuryBalanceExpectation: no REGISTRY entry for ${addr}`);
  return (perAddressMockValue * BigInt(entry.treasuries.length)).toString();
}

const ANCHOR_HASH = hash('anchor2000100'); // anchor == finalized in alchemy-finalized mode

function buildPubClient() {
  return createPublicClient({
    transport: custom({
      request: async ({ method, params }: any) => {
        if (method === 'eth_getBlockByNumber') {
          // resolveAnchors reads getBlock from `clients.pinned` in alchemy-finalized mode, never from logs/pub.
          throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
        }
        if (method === 'eth_getLogs') {
          return [
            {
              address: ADBE_ADDR,
              blockHash: hash('block2000097'),
              blockNumber: numberToHex(2_000_097n),
              data: valueData(5n),
              logIndex: numberToHex(0n),
              topics: [TRANSFER_TOPIC, addrTopic(ZERO_ADDR), addrTopic(ADBE_TREASURY)],
              transactionHash: hash('tx-mint'),
            },
            {
              address: ADBE_ADDR,
              blockHash: hash('block2000098'),
              blockNumber: numberToHex(2_000_098n),
              data: valueData(2n),
              logIndex: numberToHex(0n),
              topics: [TRANSFER_TOPIC, addrTopic(ADBE_TREASURY), addrTopic(USER_A)],
              transactionHash: hash('tx-issue'),
            },
            {
              address: ABCL_ADDR,
              blockHash: hash('block2000099'),
              blockNumber: numberToHex(2_000_099n),
              data: valueData(3n),
              logIndex: numberToHex(0n),
              topics: [TRANSFER_TOPIC, addrTopic(USER_B), addrTopic(USER_C)],
              transactionHash: hash('tx-transfer'),
            },
          ];
        }
        throw new Error(`unmocked method on pub client: ${method}`);
      },
    }),
  });
}

// retryCount: 0 mirrors production's pinned client. It also answers eth_getBlockByNumber because
// resolveAnchors reads anchors from `pinned`.
function buildPinnedClient() {
  return createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: any) => {
          if (method === 'eth_getBlockByNumber') {
            const tag = params[0];
            if (tag === 'safe') return { number: numberToHex(ANCHOR_NUM - 10n), hash: hash('safe') };
            if (tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
            throw new Error(`unexpected eth_getBlockByNumber tag/number on pinned client: ${JSON.stringify(params)}`);
          }
          if (method !== 'eth_call') throw new Error(`unmocked method on pinned client: ${method}`);
          const { to, data } = params[0];
          const toLower = (to as string).toLowerCase();
          const selector = (data as string).slice(0, 10).toLowerCase();

          // Only ADBE/ABCL are due, so any other call throws and a widened due set fails loudly.
          if (toLower === ADBE_ADDR && selector === totalSupplySelector) return u256(1_000_000n);
          if (toLower === ADBE_ADDR && selector === BALANCE_OF_SELECTOR) return u256(500_000n);
          if (toLower === ABCL_ADDR && selector === totalSupplySelector) return u256(2_000_000n);
          // ABCL has a treasury too; without this branch its balanceOf call throws below and its
          // baseline row is silently skipped.
          if (toLower === ABCL_ADDR && selector === BALANCE_OF_SELECTOR) return u256(250_000n);
          if ((toLower === ADBE_ADDR || toLower === ABCL_ADDR) && selector !== totalSupplySelector && selector !== BALANCE_OF_SELECTOR) {
            throw new Error('execution reverted'); // multiplier selector: legitimate "no multiplier"
          }
          throw new Error(`unmocked eth_call selector ${selector} on ${toLower} — expected only ADBE/ABCL to be due this tick`);
        },
      },
      { retryCount: 0 }
    ),
  });
}

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  for (const table of ['token_history_proof', 'token_days', 'public_token_series', 'tokens', 'cursors', 'events', 'balance_snapshots', 'anomalies', 'integrity_incidents', 'gaps', 'ticks', 'alerts_outbox', 'ingest_dirty', 'dirty_watermarks', 'public_status_daily']) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

/** The /status page's counters for the UTC day of `iso` (status-daily.ts). */
async function statusDay(iso: string) {
  return env.DB.prepare('SELECT ticks_total, ticks_ok, ticks_incomplete FROM public_status_daily WHERE day = ?')
    .bind(iso.slice(0, 10))
    .first();
}

async function seedCursor(lastBlock: bigint, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(Number(lastBlock), lastBlockHash, '2026-09-02T14:00:00.000Z')
    .run();
}

/** Seeds the real registry and pre-seeds a baseline for every token except ADBE/ABCL in one db.batch(),
 * including `tokens.last_snapshot_ts`, which the due-gate reads. */
async function seedRegistryWithExistingBaselines(): Promise<{ adbeId: number; abclId: number }> {
  const tokenIdByAddr = await seedTokens(env.DB);
  const others = REGISTRY.filter((e) => e.address !== ADBE_ADDR && e.address !== ABCL_ADDR);
  const statements = others.flatMap((e) => {
    const id = tokenIdByAddr.get(e.address)!;
    return [
      env.DB
        .prepare(
          `INSERT INTO balance_snapshots
             (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
           VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
        )
        .bind(id, PAST_TS, hash('preseed')),
      env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id),
    ];
  });
  await env.DB.batch(statements);
  return { adbeId: tokenIdByAddr.get(ADBE_ADDR)!, abclId: tokenIdByAddr.get(ABCL_ADDR)! };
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

describe('runTick — end-to-end', () => {
  beforeEach(async () => {
    await resetDb();
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
  });

  it('one tick advances the cursor, lands events, baselines the due tokens and writes an ok ticks row', async () => {
    const { adbeId, abclId } = await seedRegistryWithExistingBaselines();
    const pubClient = buildPubClient();
    const clients: Clients = { pinned: buildPinnedClient(), logs: pubClient };

    const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

    expect(result.ok).toBe(true);
    expect(result.anchorBlock).toBe(Number(ANCHOR_NUM));
    expect(await statusDay(NOW_OFF_HOUR)).toEqual({ ticks_total: 1, ticks_ok: 1, ticks_incomplete: 0 });

    // cursor advanced exactly to the anchor
    const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(Number(ANCHOR_NUM));
    expect(cursorRow.last_block_hash).toBe(ANCHOR_HASH);

    // events rows: exactly the 3 scripted logs, correctly classified
    const eventRows = ((await env.DB.prepare('SELECT token_id, kind, value FROM events ORDER BY block').all()).results ?? []) as any[];
    expect(eventRows.length).toBe(3);
    expect(eventRows.map((r) => r.kind)).toEqual(['mint', 'issue', 'transfer']);

    // snapshot rows: total = 190 pre-seeded + 2 new baselines this tick
    const snapCount = (await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots').first()) as any;
    expect(snapCount.n).toBe(REGISTRY.length);
    const newThisTick = (await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots WHERE ts = ?').bind(NOW_OFF_HOUR).first()) as any;
    expect(newThisTick.n).toBe(2);

    const adbeSnap = (await env.DB.prepare('SELECT * FROM balance_snapshots WHERE token_id = ? AND ts = ?').bind(adbeId, NOW_OFF_HOUR).first()) as any;
    expect(adbeSnap.is_baseline).toBe(1);
    expect(adbeSnap.finalized).toBe(1); // alchemy-finalized fast path: anchor IS finalized
    expect(adbeSnap.total_supply).toBe('1000000');
    expect(adbeSnap.treasury_balance).toBe(treasuryBalanceExpectation(ADBE_ADDR, 500_000n));

    const abclSnap = (await env.DB.prepare('SELECT * FROM balance_snapshots WHERE token_id = ? AND ts = ?').bind(abclId, NOW_OFF_HOUR).first()) as any;
    // ABCL has a treasury too
    expect(abclSnap.treasury_balance).toBe(treasuryBalanceExpectation(ABCL_ADDR, 250_000n));

    // clean R0 (and clean detectors generally — every event value is under every rule's floor,
    // and R0 has fewer than 2 same-era snapshots per token on this first-ever baseline tick)
    expect(((await env.DB.prepare('SELECT COUNT(*) as n FROM integrity_incidents').first()) as any).n).toBe(0);
    expect(((await env.DB.prepare('SELECT COUNT(*) as n FROM anomalies').first()) as any).n).toBe(0);
    // The only alert a clean first tick queues is the daily liveness message.
    const cleanAlerts = ((await env.DB.prepare('SELECT alert_type FROM alerts_outbox').all()).results ?? []) as any[];
    expect(cleanAlerts.map((r) => r.alert_type)).toEqual(['collector_alive']);

    // exactly one ticks row, ok=1, with plausible instrumentation
    const tickRows = ((await env.DB.prepare('SELECT * FROM ticks').all()).results ?? []) as any[];
    expect(tickRows.length).toBe(1);
    const tick = tickRows[0];
    expect(tick.ok).toBe(1);
    expect(tick.anchor_block).toBe(Number(ANCHOR_NUM));
    expect(typeof tick.duration_ms).toBe('number');
    expect(tick.duration_ms).toBeGreaterThanOrEqual(0);
    // custom() transports never touch globalThis.fetch — confirms the counting wrapper doesn't
    // spuriously attribute non-HTTP mocked RPC calls to the subrequest count.
    expect(tick.subrequests).toBe(0);
    // 3 events + 2 snapshot rows + 1 liveness alert + 1 ticks row
    expect(tick.rows_written).toBe(3 + 2 + 0 + 0 + 0 + 1 + 1);
    expect(tick.note).toMatch(/ingest 2000096-2000100 inserted=3 chunks=1/);
    expect(tick.note).toMatch(/detectors ran for 2 token/);
    // Per-phase wall timing, in tick order, right after the cost counters.
    expect(tick.note).toMatch(
      /d1_statements=\d+ wall_ms=\d+; phases ms: dispatch=\d+, anchors=\d+, seed=\d+, snapshots=\d+, ingest=\d+, control=\d+, detectors=\d+, materialize=\d+, stall=\d+, alerts=\d+$/
    );

    expect(result.durationMs).toBe(tick.duration_ms);
    expect(result.rowsWritten).toBe(tick.rows_written);
    expect(result.subrequests).toBe(0);
  }, 60_000);

  // history-backfill.ts: the tick queues a token that has no history_backfill row once the table
  // holds rows, from its first discovery mint minus the margin, and says so in the note.
  it('a tick queues a token new to the history backfill', async () => {
    const { abclId } = await seedRegistryWithExistingBaselines();
    await env.DB.prepare(
      "INSERT INTO history_backfill (token_id, state, queued_at, updated_at) SELECT id, 'done', ?, ? FROM tokens WHERE id <> ?"
    ).bind(PAST_TS, PAST_TS, abclId).run();
    await env.DB.prepare("INSERT INTO discovery_candidates (address, first_block, last_block, mint_count, first_seen_at) VALUES (?, 1900000, 1900000, 1, ?)")
      .bind(ABCL_ADDR, PAST_TS)
      .run();
    const result = await runTickFast(env.DB, { pinned: buildPinnedClient(), logs: buildPubClient() }, testEnv(), NOW_OFF_HOUR);
    expect(result.ok).toBe(true);
    const row = await env.DB.prepare('SELECT state, start_block, next_block FROM history_backfill WHERE token_id = ?').bind(abclId).first();
    expect(row).toEqual({ state: 'queued', start_block: 1_045_000, next_block: 1_045_000 });
    const tick = (await env.DB.prepare('SELECT note FROM ticks').first()) as any;
    expect(tick.note).toMatch(/backfill queued=1/);
  });

  // history-backfill.ts: a loaded token's buckets are rebuilt in the tick's locked publish steps.
  it('a tick rebuilds a loaded token\'s buckets and moves it to verifying', async () => {
    const { abclId } = await seedRegistryWithExistingBaselines();
    await env.DB.prepare(
      "INSERT INTO history_backfill (token_id, state, start_block, next_block, end_block, queued_at, updated_at) VALUES (?, 'loaded', 1000000, 1000101, 1000100, ?, ?)"
    ).bind(abclId, PAST_TS, PAST_TS).run();
    await env.DB.prepare(
      "INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (?, 1000050, '0xb', '0xbackfilled', 0, ?, '0x2', '5', 'mint')"
    ).bind(abclId, ZERO_ADDR).run();
    const result = await runTickFast(env.DB, { pinned: buildPinnedClient(), logs: buildPubClient() }, testEnv(), NOW_OFF_HOUR);
    expect(result.ok).toBe(true);
    expect(await env.DB.prepare('SELECT state FROM history_backfill WHERE token_id = ?').bind(abclId).first()).toEqual({ state: 'verifying' });
    const bucket = await env.DB.prepare('SELECT mint_count, mint_amount FROM events_buckets WHERE token_id = ? AND bucket = ?').bind(abclId, Math.floor(1000050 / 36000)).first();
    expect(bucket).toEqual({ mint_count: 1, mint_amount: '5' });
    const tick = (await env.DB.prepare('SELECT note FROM ticks').first()) as any;
    expect(tick.note).toMatch(/backfill buckets token=\d+ rebuilt=1, verifying/);
  });

  it('a failing read of the role registry is noted and leaves the tick ok', async () => {
    await seedRegistryWithExistingBaselines();
    const clients: Clients = { pinned: buildPinnedClient(), logs: buildPubClient() };
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input instanceof Request ? input.url : input).includes('hypersync')) throw new Error('hypersync down');
      return new Response('unexpected', { status: 599 });
    });
    try {
      const result = await runTickFast(env.DB, clients, { ...testEnv(), HYPERSYNC_TOKEN: 'not-a-real-token' }, NOW_OFF_HOUR);
      expect(result.ok).toBe(true);
      expect(result.note).toMatch(/control: hypersync down/);
      expect(result.note).not.toContain('not-a-real-token');
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('a resolveAnchors failure still notes the phases it reached', async () => {
    const failing = createPublicClient({
      transport: custom({
        request: async () => {
          throw new Error('anchor rpc down');
        },
      }),
    });
    const clients = { pinned: failing, logs: failing } as unknown as Clients;
    const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
    expect(result.ok).toBe(false);
    expect(result.note).toMatch(/resolveAnchors failed/);
    expect(result.note).toMatch(/d1_statements=\d+ wall_ms=\d+; phases ms: dispatch=\d+, anchors=\d+$/);
  }, 60_000);
});

/** The ingest lag guard in runTick: a cursor lagging the anchor past the ceiling skips ingest only. */
describe('runTick — uniform ingest lag guard', () => {
  function buildNoLogsPubClient() {
    return createPublicClient({
      transport: custom({
        request: async ({ method }: any) => {
          throw new Error(`unmocked/unexpected method on pub/logs client: ${method} — ingest must never run under the lag guard`);
        },
      }),
    });
  }

  beforeEach(async () => {
    await resetDb();
  });

  it('a cursor lagging the anchor by more than the ceiling skips ingest but keeps the rest of the tick', async () => {
    const { adbeId, abclId } = await seedRegistryWithExistingBaselines();
    // A 2_000_000-block lag is over TICK_INGEST_LAG_CEILING_BLOCKS. assessStall still runs but returns
    // 'ok' via its !latestTick early-return (resetDb leaves ticks empty); real escalation is the next describe's.
    await seedCursor(100n, hash('cursor-lag-ceiling'));

    const clients: Clients = { pinned: buildPinnedClient(), logs: buildNoLogsPubClient() };
    const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

    expect(result.note).toMatch(/ingest skipped: cursor lag 2000000 > ceiling/);
    // ok=false on purpose: the skip is healthy, but ok=false keeps assessStall seeing the stall on the
    // next tick (see the next describe).
    expect(result.ok).toBe(false);

    // cursor untouched — ingest genuinely never ran (buildNoLogsPubClient throws on ANY call).
    const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(100);

    // the rest of the tick ran: one ticks row, and ADBE/ABCL (no pre-seeded baseline) were baselined
    const tickRows = ((await env.DB.prepare('SELECT * FROM ticks').all()).results ?? []) as any[];
    expect(tickRows.length).toBe(1);
    expect(await statusDay(NOW_OFF_HOUR)).toEqual({ ticks_total: 1, ticks_ok: 0, ticks_incomplete: 0 });
    expect(result.note).toMatch(/snapshots written=2 errors=0(;|$)/);
    const newSnaps = (await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots WHERE ts = ?').bind(NOW_OFF_HOUR).first()) as any;
    expect(newSnaps.n).toBe(2);
    expect(adbeId).toBeGreaterThan(0);
    expect(abclId).toBeGreaterThan(0);
  }, 60_000);
});

/**
 * Regression guard: a lag-ceiling skip marks the tick ok=0, because assessStall only compares cursor and anchor
 * when the latest ticks row is ok=0. Two lagging ticks in a row, the second crossing gaps.ts's own ceiling,
 * must still declare a gap.
 */
describe('runTick — the lag guard does not strand gaps.ts escalation', () => {
  const GUARD_CURSOR = 1_000_000n;
  const TICK_A_ANCHOR = GUARD_CURSOR + 1_200_000n; // lag=1,200,000: past OUR ceiling (1M), under gaps.ts's (1.5M)
  const TICK_B_ANCHOR = GUARD_CURSOR + 1_600_000n; // cursor still frozen -> lag=1,600,000: past gaps.ts's ceiling too
  const TICK_A_NOW = '2026-09-02T14:40:00.000Z';
  const TICK_B_NOW = '2026-09-02T14:50:00.000Z';

  function buildPinnedClientAt(anchorNum: bigint, anchorHash: string) {
    return createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(anchorNum - 10n), hash: hash('safe-lag-guard') };
              if (tag === 'finalized') return { number: numberToHex(anchorNum), hash: anchorHash };
              throw new Error(`unexpected eth_getBlockByNumber tag/number: ${JSON.stringify(params)}`);
            }
            throw new Error(`pinned client should not be called for ${method} — nothing is due either tick`);
          },
        },
        { retryCount: 0 }
      ),
    });
  }

  function buildNoLogsPubClient() {
    return createPublicClient({
      transport: custom({
        request: async ({ method }: any) => {
          throw new Error(`unmocked/unexpected method on pub/logs client: ${method} — ingest must never run under the lag guard`);
        },
      }),
    });
  }

  beforeEach(async () => {
    await resetDb();
    await seedCursor(GUARD_CURSOR, hash('cursor-lag-guard-seed'));
    // Nothing is due on either tick, so the test isolates the guard/escalation interaction.
    const tokenIdByAddr = await seedTokens(env.DB);
    // Also stamps last_snapshot_ts in the same batch.
    await env.DB.batch(
      REGISTRY.flatMap((e) => {
        const id = tokenIdByAddr.get(e.address)!;
        return [
          env.DB
            .prepare(
              `INSERT INTO balance_snapshots
                 (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
               VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
            )
            .bind(id, PAST_TS, hash('preseed-lag-guard')),
          env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id),
        ];
      })
    );
    // assessStall only looks past "nothing to assess" when the latest ticks row is ok=0, so seed a failed prior
    // tick.
    await env.DB
      .prepare('INSERT INTO ticks (ts, anchor_block, ok, note) VALUES (?, ?, 0, ?)')
      .bind('2026-09-02T14:30:00.000Z', Number(GUARD_CURSOR), 'prior failed tick (seeded)')
      .run();
  });

  it('tick A stays stalled within the gaps ceiling; tick B escalates to a gap', async () => {
    const logsClient = buildNoLogsPubClient();

    const resultA = await runTickFast(
      env.DB,
      { pinned: buildPinnedClientAt(TICK_A_ANCHOR, hash('anchor-lag-guard-a')), logs: logsClient },
      testEnv(),
      TICK_A_NOW
    );
    expect(resultA.ok).toBe(false);
    expect(resultA.note).toMatch(/ingest skipped: cursor lag 1200000 > ceiling/);
    expect(resultA.note).toMatch(/within stall ceiling, will retry next tick/);
    expect(resultA.note).not.toMatch(/gap declared/);

    const cursorAfterA = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
    expect(cursorAfterA.last_block).toBe(Number(GUARD_CURSOR)); // still frozen — ingest never ran

    // Tick B: the cursor never moved and the lag now crosses gaps.ts's ceiling. Reachable only because tick A's
    // ticks row has ok=0.
    const resultB = await runTickFast(
      env.DB,
      { pinned: buildPinnedClientAt(TICK_B_ANCHOR, hash('anchor-lag-guard-b')), logs: logsClient },
      testEnv(),
      TICK_B_NOW
    );
    expect(resultB.note).toMatch(/ingest skipped: cursor lag 1600000 > ceiling/);
    expect(resultB.note).toMatch(/gap declared blocks 1000001-2600000/);

    const gapRows = ((await env.DB.prepare('SELECT * FROM gaps').all()).results ?? []) as any[];
    expect(gapRows.length).toBe(1);
    expect(gapRows[0].from_block).toBe(Number(GUARD_CURSOR) + 1);
    expect(gapRows[0].to_block).toBe(Number(TICK_B_ANCHOR));
    expect(gapRows[0].resolved).toBe(0);

    const rebaselineIncidents = (
      (await env.DB.prepare("SELECT * FROM integrity_incidents WHERE type = 'rebaseline'").all()).results ?? []
    ) as any[];
    expect(rebaselineIncidents.length).toBe(REGISTRY.length);

    // The gap declaration jumps the cursor to the anchor (assessStall's db.batch), so a third tick would resume
    // ordinary ingest.
    const cursorAfterB = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
    expect(cursorAfterB.last_block).toBe(Number(TICK_B_ANCHOR));
  }, 60_000);
});

/** Wraps a D1Database, recording each prepare()'s SQL into `log` so tests can assert call order. */
function recordingDb(realDb: D1Database, log: string[]): D1Database {
  const wrapped = {
    prepare(sql: string) {
      log.push(sql);
      return (realDb as any).prepare(sql);
    },
    batch: (realDb as any).batch.bind(realDb),
  };
  return wrapped as unknown as D1Database;
}

/**
 * Order compliance: assessStall/rebaseline escalation must run after the detector loop. rebaseline() writes no
 * balance_snapshots itself, so a data-state assertion would pass in either order. Instead one active token
 * (snapshot stamped with this tick's ts) runs the detector loop's SQL (runR0's era-pair lookup), and the test
 * asserts via recordingDb's log that it precedes assessStall's first query (`SELECT ok FROM ticks ...`).
 */
describe('runTick — order compliance: stall bookkeeping runs after detectors', () => {
  const ORDER_CURSOR_BLOCK = 1_000_000n;
  const ORDER_ANCHOR_NUM = ORDER_CURSOR_BLOCK + 1_500_001n; // > STALL_GAP_CEILING_BLOCKS behind
  const ORDER_ANCHOR_HASH = hash('order-anchor');
  const ORDER_NOW = '2026-09-02T14:37:00.000Z'; // off-hour — nothing due regardless of escalation

  // Distinctive SQL fragments identifying "the detector loop ran" vs. "assessStall ran".
  const DETECTOR_QUERY_MARKER = 'ORDER BY block DESC, id DESC LIMIT 2'; // detect-r0.ts's loadSameEraPair / detect-rules.ts's R4, both use this exact text
  const ASSESS_STALL_QUERY_MARKER = 'SELECT ok FROM ticks'; // gaps.ts's assessStall, unique to it

  beforeEach(async () => {
    await resetDb();
  });

  function buildAlwaysStallingPubClient() {
    return createPublicClient({
      transport: custom({
        request: async ({ method, params }: any) => {
          // resolveAnchors reads getBlock from `pinned` in alchemy-finalized mode, never from pub/logs.
          if (method === 'eth_getBlockByNumber') {
            throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
          }
          if (method === 'eth_getLogs') {
            throw new Error('simulated RPC failure — every getLogs call fails, forcing a genuine stall');
          }
          throw new Error(`unmocked method: ${method}`);
        },
      }),
    });
  }

  it('a gap-declare tick runs the detector loop before assessStall and produces nothing from post-rebaseline state', async () => {
    // ADBE is made active by a snapshot stamped ts=ORDER_NOW so the detector loop does real SQL; every other
    // token has an older snapshot, so nothing is due.
    const tokenIdByAddr = await seedTokens(env.DB);
    const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;
    const others = REGISTRY.filter((e) => e.address !== ADBE_ADDR);
    // Also stamps last_snapshot_ts for every pre-seeded token, including ADBE.
    await env.DB.batch([
      ...others.flatMap((e) => {
        const id = tokenIdByAddr.get(e.address)!;
        return [
          env.DB
            .prepare(
              `INSERT INTO balance_snapshots
                 (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
               VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
            )
            .bind(id, PAST_TS, hash('preseed-order')),
          env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id),
        ];
      }),
      env.DB
        .prepare(
          `INSERT INTO balance_snapshots
             (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
           VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
        )
        .bind(adbeId, ORDER_NOW, hash('adbe-active-order')),
      // r0_pending_block puts ADBE in the detector loop, as a real snapshot would (block 1 <= cursor).
      env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ?, r0_pending_block = 1 WHERE id = ?').bind(ORDER_NOW, adbeId),
    ]);

    await seedCursor(ORDER_CURSOR_BLOCK, hash('order-cursor'));
    // assessStall's gate requires the LATEST ticks row to be ok=0 ("a stall is currently active").
    await env.DB
      .prepare('INSERT INTO ticks (ts, anchor_block, ok, note) VALUES (?, ?, 0, ?)')
      .bind('2026-09-02T14:27:00.000Z', Number(ORDER_CURSOR_BLOCK), 'prior failed tick (seeded)')
      .run();

    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            // resolveAnchors reads anchors from here; nothing is due, so no eth_call should arrive.
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(ORDER_ANCHOR_NUM - 10n), hash: hash('order-safe') };
              if (tag === 'finalized') return { number: numberToHex(ORDER_ANCHOR_NUM), hash: ORDER_ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag/number: ${JSON.stringify(params)}`);
            }
            throw new Error(`pinned client should not be called for ${method} — nothing is due this tick`);
          },
        },
        { retryCount: 0 }
      ),
    });
    const pubClient = buildAlwaysStallingPubClient();
    const clients: Clients = { pinned, logs: pubClient };

    const callLog: string[] = [];
    const result = await runTickFast(recordingDb(env.DB, callLog), clients, testEnv(), ORDER_NOW);

    expect(result.ok).toBe(false);
    expect(result.note).toMatch(/gap declared/);
    expect(result.note).toMatch(/detectors ran for 1 token/);

    // The detector loop's query ran before assessStall's: the actual ordering guard.
    const detectorIdx = callLog.findIndex((sql) => sql.includes(DETECTOR_QUERY_MARKER));
    const stallIdx = callLog.findIndex((sql) => sql.includes(ASSESS_STALL_QUERY_MARKER));
    expect(detectorIdx).toBeGreaterThanOrEqual(0);
    expect(stallIdx).toBeGreaterThanOrEqual(0);
    expect(detectorIdx).toBeLessThan(stallIdx);

    // The escalation actually ran and declared a gap.
    const gapRows = ((await env.DB.prepare('SELECT * FROM gaps').all()).results ?? []) as any[];
    expect(gapRows.length).toBe(1);
    expect(gapRows[0].resolved).toBe(0);

    // One rebaseline incident per registered token, including ADBE: rebaseline is global.
    const rebaselineIncidents = (
      (await env.DB.prepare("SELECT * FROM integrity_incidents WHERE type = 'rebaseline'").all()).results ?? []
    ) as any[];
    expect(rebaselineIncidents.length).toBe(REGISTRY.length);
    expect(rebaselineIncidents.every((i) => i.resolved === 0)).toBe(true);

    // Detectors produced nothing beyond the rebaseline incidents: no R0 incidents, no R1-R5 anomalies.
    const totalIncidents = (await env.DB.prepare('SELECT COUNT(*) as n FROM integrity_incidents').first()) as any;
    expect(totalIncidents.n).toBe(REGISTRY.length); // all rebaseline, nothing else
    const anomalyCount = (await env.DB.prepare('SELECT COUNT(*) as n FROM anomalies').first()) as any;
    expect(anomalyCount.n).toBe(0);

    // No forced rebaseline row: the count is unchanged from the pre-seed (ADBE's baseline row was pre-seeded).
    const totalSnaps = (await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots').first()) as any;
    expect(totalSnaps.n).toBe(REGISTRY.length);
  }, 60_000);
});

/** Exception safety: no stage after resolveAnchors may throw out of runTick. `poisonOnQuery` makes one
 * unrelated query (takeSnapshots' existing-snapshot lookup) throw, like an intermittent D1 disconnect. */
function poisonOnQuery(realDb: D1Database, sqlMarker: string, errorMessage: string): D1Database {
  const poisoned = {
    prepare(sql: string) {
      if (sql.includes(sqlMarker)) throw new Error(errorMessage);
      return (realDb as any).prepare(sql);
    },
    batch: (realDb as any).batch.bind(realDb),
  };
  return poisoned as unknown as D1Database;
}

describe('runTick — exception safety: no stage failure escapes runTick', () => {
  const POISON_ANCHOR_NUM = 5_000_100n;
  const POISON_MESSAGE = 'POISONED: simulated D1 disconnect mid-tick (takeSnapshots existing-snapshot query)';

  beforeEach(async () => {
    await resetDb();
    await seedCursor(POISON_ANCHOR_NUM - 5n, hash('poison-cursor'));
  });

  it('a takeSnapshots-stage D1 failure does not escape runTick: it returns {ok:false} and leaves a truthful ticks row', async () => {
    const pub = createPublicClient({
      transport: custom({
        request: async ({ method, params }: any) => {
          // resolveAnchors reads getBlock from `pinned` in alchemy-finalized mode.
          if (method === 'eth_getBlockByNumber') {
            throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
          }
          throw new Error(`getLogs should not be called — the tick fails before ingest runs: ${method}`);
        },
      }),
    });
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            // resolveAnchors must succeed so the tick reaches the poisoned takeSnapshots stage; no eth_call expected.
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(POISON_ANCHOR_NUM - 10n), hash: hash('poison-safe') };
              if (tag === 'finalized') return { number: numberToHex(POISON_ANCHOR_NUM), hash: hash('poison-finalized') };
              throw new Error(`unexpected eth_getBlockByNumber tag/number: ${JSON.stringify(params)}`);
            }
            throw new Error(`pinned client should not be called for ${method} — the tick fails before any eth_call`);
          },
        },
        { retryCount: 0 }
      ),
    });
    const clients: Clients = { pinned, logs: pub };

    // The poisoned query: takeSnapshots' `SELECT id, last_snapshot_ts FROM tokens WHERE id IN (...)` read.
    const poisonedDb = poisonOnQuery(env.DB, 'last_snapshot_ts FROM tokens', POISON_MESSAGE);

    // An unhandled rejection here fails the test, so a plain await is the proof.
    const result = await runTickFast(poisonedDb, clients, testEnv(), '2026-09-02T14:37:00.000Z');

    expect(result.ok).toBe(false);
    expect(result.note).toContain(POISON_MESSAGE);

    // Recorded via the REAL (unpoisoned) db reference — same underlying store.
    const tickRows = ((await env.DB.prepare('SELECT * FROM ticks').all()).results ?? []) as any[];
    expect(tickRows.length).toBe(1);
    expect(tickRows[0].ok).toBe(0);
    expect(tickRows[0].note).toContain(POISON_MESSAGE);
    expect(typeof tickRows[0].duration_ms).toBe('number');
    expect(await statusDay('2026-09-02T14:37:00.000Z')).toEqual({ ticks_total: 1, ticks_ok: 0, ticks_incomplete: 1 });
  }, 60_000);

  it('a persistent tick-body failure still fires deadman and flushAlerts', async () => {
    const pub = createPublicClient({
      transport: custom({
        request: async ({ method, params }: any) => {
          if (method === 'eth_getBlockByNumber') {
            throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
          }
          throw new Error(`getLogs should not be called — the tick fails before ingest runs: ${method}`);
        },
      }),
    });
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(POISON_ANCHOR_NUM - 10n), hash: hash('poison-safe-2') };
              if (tag === 'finalized') return { number: numberToHex(POISON_ANCHOR_NUM), hash: hash('poison-finalized-2') };
              throw new Error(`unexpected eth_getBlockByNumber tag/number: ${JSON.stringify(params)}`);
            }
            throw new Error(`pinned client should not be called for ${method} — the tick fails before any eth_call`);
          },
        },
        { retryCount: 0 }
      ),
    });
    const clients: Clients = { pinned, logs: pub };

    // The poisoned query: takeSnapshots' `SELECT id, last_snapshot_ts FROM tokens WHERE id IN (...)` read.
    const poisonedDb = poisonOnQuery(env.DB, 'last_snapshot_ts FROM tokens', POISON_MESSAGE);

    // Cursor is 37 minutes behind nowIso, past DEADMAN_STALE_MS (35 min), and no balance_snapshots row
    // exists, so deadman sees both signals stale and queues a heartbeat.
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const telegramEnv: Env = { ...testEnv(), TELEGRAM_BOT_TOKEN: 'test-bot-token', TELEGRAM_CHAT_ID: 'test-chat-id' };
      const result = await runTickFast(poisonedDb, clients, telegramEnv, '2026-09-02T14:37:00.000Z');

      expect(result.ok).toBe(false);

      // deadman fired: a heartbeat alert was queued...
      const alertRows = ((await env.DB.prepare("SELECT * FROM alerts_outbox WHERE severity = 'heartbeat'").all()).results ?? []) as any[];
      expect(alertRows).toHaveLength(1);
      // ...and flushAlerts delivered it instead of leaving it at delivered=0.
      expect(alertRows[0].delivered).toBe(1);
      // Two sends: the dead-man heartbeat and the first-ever daily liveness message.
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [url] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://api.telegram.org/bottest-bot-token/sendMessage');
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

/** Free-tier bootstrap: baselining all 192 tokens in one tick costs 641 subrequests via the pinned batch
 * transport, over the free tier's 50 cap. Runs the real runTick and REGISTRY with a generic pinned mock
 * (dispatches by selector) to prove BOOTSTRAP_BATCH_TOKENS is wired end to end. */
describe('runTick — free-tier bootstrap staggering (no Workers Paid)', () => {
  // The starvation-guard rotation (offset = anchor.number % due.length) is computed per takeSnapshots call, and
  // D1_IN_CLAUSE_BATCH chunking makes two calls per tick (100 + 92). With BOOTSTRAP_BATCH_TOKENS=40 only
  // chunk 1 matters: due.length is 100 on tick 1 and 60 on tick 2. The anchor is divisible by both, so
  // offset=0 on both ticks and the "first 40, then next 40" assertions are exact.
  // Rotation has its own test in snapshots.test.ts.
  const STAGGER_ANCHOR_NUM = 9_000_000n;
  const STAGGER_ANCHOR_HASH = hash('stagger-anchor');
  const TICK1_NOW = '2026-09-02T14:37:00.000Z'; // off-hour
  const TICK2_NOW = '2026-09-02T14:47:00.000Z'; // off-hour, 10 min later (next cron slot)

  beforeEach(async () => {
    await resetDb();
    // Cursor at the anchor, so ingest's loop never runs and no getLogs mock is needed.
    await seedCursor(STAGGER_ANCHOR_NUM, STAGGER_ANCHOR_HASH);
  });

  function buildStaggerPubClient() {
    return createPublicClient({
      transport: custom({
        request: async ({ method, params }: any) => {
          // resolveAnchors reads getBlock from `pinned` in alchemy-finalized mode.
          if (method === 'eth_getBlockByNumber') {
            throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
          }
          throw new Error('getLogs should not be called — cursor already sits at the anchor');
        },
      }),
    });
  }

  function buildGenericPinnedClient() {
    return createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(STAGGER_ANCHOR_NUM - 10n), hash: hash('stagger-safe') };
              if (tag === 'finalized') return { number: numberToHex(STAGGER_ANCHOR_NUM), hash: STAGGER_ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag/number: ${JSON.stringify(params)}`);
            }
            if (method !== 'eth_call') throw new Error(`unmocked method: ${method}`);
            const selector = (params[0].data as string).slice(0, 10).toLowerCase();
            if (selector === totalSupplySelector) return u256(1000n);
            if (selector === BALANCE_OF_SELECTOR) return u256(0n);
            throw new Error('execution reverted'); // multiplier: legitimate "no multiplier" for every token here
          },
        },
        { retryCount: 0 }
      ),
    });
  }

  it('first tick baselines BOOTSTRAP_BATCH_TOKENS (40) of 192 tokens, the second tick the next 40', async () => {
    const pubClient = buildStaggerPubClient();
    const clients: Clients = { pinned: buildGenericPinnedClient(), logs: pubClient };

    // runTickFast defaults sleepFn to a no-op; the next test covers the real sleepFn passthrough.
    const first = await runTickFast(env.DB, clients, testEnv(), TICK1_NOW);
    expect(first.ok).toBe(true);
    expect(first.note).toMatch(/snapshots written=40 errors=0/);

    const afterFirst = ((await env.DB.prepare('SELECT token_id FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(TICK1_NOW).all()).results ?? []) as any[];
    expect(afterFirst.length).toBe(40);

    const tokenIdByAddr = await seedTokens(env.DB); // idempotent — just to resolve ids for the assertion below
    const first40Ids = REGISTRY.slice(0, 40).map((e) => tokenIdByAddr.get(e.address)!).sort((a, b) => a - b);
    expect(afterFirst.map((r) => r.token_id).sort((a, b) => a - b)).toEqual(first40Ids);

    const totalAfterFirst = (await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots').first()) as any;
    expect(totalAfterFirst.n).toBe(40); // nothing else baselined yet

    const second = await runTickFast(env.DB, clients, testEnv(), TICK2_NOW);
    expect(second.ok).toBe(true);
    expect(second.note).toMatch(/snapshots written=40 errors=0/);

    const afterSecond = ((await env.DB.prepare('SELECT token_id FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(TICK2_NOW).all()).results ?? []) as any[];
    expect(afterSecond.length).toBe(40);
    const next40Ids = REGISTRY.slice(40, 80).map((e) => tokenIdByAddr.get(e.address)!).sort((a, b) => a - b);
    expect(afterSecond.map((r) => r.token_id).sort((a, b) => a - b)).toEqual(next40Ids);

    // No overlap between the two ticks' batches, and the running total is exactly 80.
    const overlap = afterFirst.map((r) => r.token_id).filter((id) => next40Ids.includes(id));
    expect(overlap).toEqual([]);
    const totalAfterSecond = (await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots').first()) as any;
    expect(totalAfterSecond.n).toBe(80);
  }, 60_000);

  it("runTick forwards a caller-supplied sleepFn all the way to takeSnapshots' pinned-read staggering (passthrough)", async () => {
    // The one test driving the real runTick (not runTickFast) with a counting sleepFn spy: it proves index.ts
    // forwards sleepFn to takeSnapshots.
    const pubClient = buildStaggerPubClient();
    const clients: Clients = { pinned: buildGenericPinnedClient(), logs: pubClient };
    const sleeps: number[] = [];
    const spy = async (ms: number) => {
      sleeps.push(ms);
    };

    const result = await runTick(env.DB, clients, testEnv(), TICK1_NOW, spy);
    expect(result.ok).toBe(true);
    expect(result.note).toMatch(/snapshots written=40 errors=0/);

    // 40 due tokens -> PINNED_READ_STAGGER_BATCHES (4) waves -> 3 pauses of PINNED_READ_STAGGER_PAUSE_MS each.
    expect(sleeps).toEqual([PINNED_READ_STAGGER_PAUSE_MS, PINNED_READ_STAGGER_PAUSE_MS, PINNED_READ_STAGGER_PAUSE_MS]);
  }, 60_000);
});

/**
 * Relay dispatch: the cron tick asks GitHub to run the ingest relay, and leaves ingestion to it
 * while the cursor stays within bounds. Every case below stubs the global fetch, which is also how
 * the tick's subrequest counter sees the dispatch.
 */
describe('runTick — relay dispatch', () => {
  const GH_TOKEN = 'github_pat_SECRET_DO_NOT_LEAK';
  const RELAY_WORKFLOW = 'example-owner/example-ops/cron-relay.yml';
  const DISPATCH_URL = 'https://api.github.com/repos/example-owner/example-ops/actions/workflows/cron-relay.yml/dispatches';

  function dispatchEnv(): Env {
    return { ...testEnv(), GH_DISPATCH_TOKEN: GH_TOKEN, RELAY_WORKFLOW };
  }

  function noLogsClient() {
    return createPublicClient({
      transport: custom({
        request: async ({ method }: any) => {
          throw new Error(`own ingest must not run while the relay owns it: ${method}`);
        },
      }),
    });
  }

  const cronTick = (clients: Clients, e: Env, nowIso: string) => runTick(env.DB, clients, e, nowIso, NO_SLEEP, { dispatchRelay: true });

  async function everythingWritten(): Promise<string> {
    const ticks = JSON.stringify((await env.DB.prepare('SELECT note FROM ticks').all()).results);
    const alerts = JSON.stringify((await env.DB.prepare('SELECT message FROM alerts_outbox').all()).results);
    return ticks + alerts;
  }

  beforeEach(async () => {
    await resetDb();
    await seedRegistryWithExistingBaselines();
  });

  it('dispatches once, skips only its own ingest, and stays ok with the dispatch counted as a subrequest', async () => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await cronTick({ pinned: buildPinnedClient(), logs: noLogsClient() }, dispatchEnv(), NOW_OFF_HOUR);
    vi.unstubAllGlobals();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(DISPATCH_URL);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ ref: 'master' });
    expect(init.headers.Authorization).toBe(`Bearer ${GH_TOKEN}`);

    expect(result.ok).toBe(true);
    expect(result.subrequests).toBe(1);
    expect(result.note).toMatch(/relay dispatched/);
    expect(result.note).toMatch(/ingest delegated to relay \(cursor lag 5\)/);
    // the rest of the tick still ran: snapshots for the two due tokens, and a ticks row
    expect(result.note).toMatch(/snapshots written=2 errors=0/);
    const cursor = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
    expect(cursor.last_block).toBe(Number(CURSOR_SEED));
  }, 60_000);

  it('does not dispatch without a token, or when the caller did not ask for it (the /__tick path)', async () => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const noToken = await cronTick({ pinned: buildPinnedClient(), logs: buildPubClient() }, testEnv(), NOW_OFF_HOUR);
    expect(noToken.note).toMatch(/ingest 2000096-2000100/);
    expect(noToken.note).not.toMatch(/relay/);

    await seedCursor(CURSOR_SEED, hash('cursor2000095')).catch(() => {});
    await env.DB.prepare('UPDATE cursors SET last_block = ? WHERE id = 1').bind(Number(CURSOR_SEED)).run();
    const manual = await runTick(env.DB, { pinned: buildPinnedClient(), logs: buildPubClient() }, dispatchEnv(), '2026-09-02T14:47:00.000Z', NO_SLEEP);
    vi.unstubAllGlobals();

    expect(manual.note).not.toMatch(/relay/);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 60_000);

  it('does not dispatch when RELAY_WORKFLOW is unset, exactly as without a token', async () => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await cronTick({ pinned: buildPinnedClient(), logs: buildPubClient() }, { ...dispatchEnv(), RELAY_WORKFLOW: undefined }, NOW_OFF_HOUR);
    vi.unstubAllGlobals();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.note).toMatch(/ingest 2000096-2000100/);
    expect(result.note).not.toMatch(/relay/);
  }, 60_000);

  it('a malformed RELAY_WORKFLOW fails closed: no dispatch, own ingest, a note saying why, never the value', async () => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);
    const bad = 'evil.example/../x?y=1';

    const result = await cronTick({ pinned: buildPinnedClient(), logs: buildPubClient() }, { ...dispatchEnv(), RELAY_WORKFLOW: bad }, NOW_OFF_HOUR);
    vi.unstubAllGlobals();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.note).toMatch(/relay dispatch skipped: RELAY_WORKFLOW is not owner\/repo\/workflow\.yml/);
    expect(result.note).toMatch(/ingest 2000096-2000100/);
    expect(await everythingWritten()).not.toContain(bad);
  }, 60_000);

  it('falls back to its own ingest when the dispatch fails, and the token never reaches a note or alert', async () => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`fetch failed: Authorization Bearer ${GH_TOKEN}`)));

    const result = await cronTick({ pinned: buildPinnedClient(), logs: buildPubClient() }, dispatchEnv(), NOW_OFF_HOUR);
    vi.unstubAllGlobals();

    expect(result.note).toMatch(/relay dispatch failed/);
    expect(result.note).toMatch(/ingest 2000096-2000100 inserted=3/);
    expect(await everythingWritten()).not.toContain(GH_TOKEN);
  }, 60_000);

  it('falls back on a non-2xx that is not an auth failure, without alerting', async () => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"Server Error"}', { status: 502 })));

    const result = await cronTick({ pinned: buildPinnedClient(), logs: buildPubClient() }, dispatchEnv(), NOW_OFF_HOUR);
    vi.unstubAllGlobals();

    expect(result.note).toMatch(/relay dispatch failed \(HTTP 502\)/);
    expect(result.note).toMatch(/ingest 2000096-2000100/);
    // Only the daily liveness message: a 502 is retried next tick, never an incident.
    const queued = ((await env.DB.prepare('SELECT alert_type FROM alerts_outbox').all()).results ?? []) as any[];
    expect(queued.map((r) => r.alert_type)).toEqual(['collector_alive']);
  }, 60_000);

  it.each([401, 403])('HTTP %i raises one incident alert per 24h and falls back to own ingest', async (status) => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"Bad credentials"}', { status })));
    const clients = () => ({ pinned: buildPinnedClient(), logs: buildPubClient() }) as Clients;

    const first = await cronTick(clients(), dispatchEnv(), NOW_OFF_HOUR);
    expect(first.note).toMatch(new RegExp(`relay dispatch token rejected \\(HTTP ${status}\\)`));
    expect(first.note).toMatch(/ingest 2000096-2000100/);

    const alertRows = async () =>
      ((await env.DB.prepare("SELECT severity, message, alert_type FROM alerts_outbox WHERE alert_type = 'relay_dispatch_auth'").all()).results ?? []) as any[];
    let rows = await alertRows();
    expect(rows.length).toBe(1);
    expect(rows[0].severity).toBe('incident');
    expect(rows[0].message).toMatch(new RegExp(`token rejected \\(HTTP ${status}\\)`));
    expect(rows[0].message).not.toMatch(/workflow/);

    await cronTick(clients(), dispatchEnv(), '2026-09-02T20:37:00.000Z'); // six hours later: inside the 24h window
    expect((await alertRows()).length).toBe(1);

    await cronTick(clients(), dispatchEnv(), '2026-09-03T14:47:00.000Z'); // more than 24h after the first
    rows = await alertRows();
    expect(rows.length).toBe(2);

    vi.unstubAllGlobals();
    expect(await everythingWritten()).not.toContain(GH_TOKEN);
  }, 60_000);

  it.each([404, 422])('HTTP %i raises a workflow-not-found incident alert, once per 24h, and falls back to own ingest', async (status) => {
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"Not Found"}', { status })));
    const clients = () => ({ pinned: buildPinnedClient(), logs: buildPubClient() }) as Clients;

    const first = await cronTick(clients(), dispatchEnv(), NOW_OFF_HOUR);
    expect(first.note).toMatch(new RegExp(`relay dispatch workflow not found or disabled \\(HTTP ${status}\\)`));
    expect(first.note).toMatch(/ingest 2000096-2000100/);

    const rows = async () =>
      ((await env.DB.prepare("SELECT severity, message FROM alerts_outbox WHERE alert_type = 'relay_dispatch_workflow'").all()).results ?? []) as any[];
    expect((await rows()).length).toBe(1);
    expect((await rows())[0].severity).toBe('incident');
    expect((await rows())[0].message).toMatch(new RegExp(`workflow not found or disabled \\(HTTP ${status}\\)`));
    expect((await rows())[0].message).not.toMatch(/token rejected/);

    await cronTick(clients(), dispatchEnv(), '2026-09-02T20:37:00.000Z');
    expect((await rows()).length).toBe(1);
    await cronTick(clients(), dispatchEnv(), '2026-09-03T14:47:00.000Z');
    expect((await rows()).length).toBe(2);

    vi.unstubAllGlobals();
    expect(await everythingWritten()).not.toContain(GH_TOKEN);
  }, 60_000);

  it('resumes its own ingest once the cursor lags beyond the delegation bound, even though the dispatch succeeded', async () => {
    const lag = BigInt(RELAY_DELEGATED_MAX_LAG_BLOCKS) + 1n;
    await seedCursor(ANCHOR_NUM - lag, hash('cursor-far'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    const result = await cronTick({ pinned: buildPinnedClient(), logs: buildPubClient() }, dispatchEnv(), NOW_OFF_HOUR);
    vi.unstubAllGlobals();

    expect(result.note).toMatch(/relay dispatched/);
    expect(result.note).not.toMatch(/delegated/);
    // Its own ingest was attempted: the mocked logs client has no block reads for a range this far
    // back, so the attempt shows up as a stall rather than a completed range.
    expect(result.note).toMatch(/ingest stalled/);
  }, 60_000);
});

/** Step 8b: the once-a-day Robinhood official token list check, cron ticks only. */
describe('runTick — Robinhood official token list check', () => {
  beforeEach(async () => {
    await resetDb();
    await seedCursor(CURSOR_SEED, hash('cursor2000095'));
  });

  const NEW_ADDR = '0x' + 'd4'.repeat(20);
  const listBody = (extra: { address: string; symbol: string }[]) => ({
    assets: [...REGISTRY.map((e) => ({ address: e.address, symbol: e.ticker })), ...extra].map((e) => ({
      id: '0x01', tokenSymbol: e.symbol, tokenName: `${e.symbol} • Robinhood Token`, tokenDecimals: 18, isin: 'X',
      status: 'ASSET_STATUS_ACTIVE', currentMultiplier: '1.000000000000000000', pendingMultiplier: '',
      deployments: [{ contractAddress: e.address, chainId: 4663, networkName: 'Robinhood Chain' }],
    })),
  });

  it('a failing list fetch leaves the tick ok, with the same ingest and snapshots', async () => {
    await seedRegistryWithExistingBaselines();
    const clients: Clients = { pinned: buildPinnedClient(), logs: buildPubClient() };
    const listFetch = vi.fn(async () => { throw new Error('egress refused'); });
    const result = await runTick(env.DB, clients, testEnv(), NOW_OFF_HOUR, NO_SLEEP, { robinhoodListFetch: listFetch as unknown as typeof fetch });

    expect(result.ok).toBe(true);
    expect(listFetch).toHaveBeenCalledTimes(1);
    expect(result.note).toMatch(/ingest 2000096-2000100 inserted=3 chunks=1/);
    expect(result.note).toMatch(/robinhood list check failed/);
    expect(((await env.DB.prepare('SELECT COUNT(*) as n FROM balance_snapshots WHERE ts = ?').bind(NOW_OFF_HOUR).first()) as any).n).toBe(2);
    const alertTypes = ((await env.DB.prepare('SELECT alert_type FROM alerts_outbox').all()).results ?? []).map((r: any) => r.alert_type);
    expect(alertTypes).toEqual(['collector_alive']);
  }, 60_000);

  it('a new official address in the list queues its alert in the same tick', async () => {
    await seedRegistryWithExistingBaselines();
    const clients: Clients = { pinned: buildPinnedClient(), logs: buildPubClient() };
    const listFetch = vi.fn(async () => new Response(JSON.stringify(listBody([{ address: NEW_ADDR, symbol: 'NEWT' }]))));
    const result = await runTick(env.DB, clients, testEnv(), NOW_OFF_HOUR, NO_SLEEP, { robinhoodListFetch: listFetch as unknown as typeof fetch });

    expect(result.ok).toBe(true);
    const messages = ((await env.DB.prepare('SELECT message FROM alerts_outbox ORDER BY id').all()).results ?? []).map((r: any) => r.message);
    expect(messages).toContain(`new official Robinhood token: NEWT ${NEW_ADDR} — run \`npm run registry:sync\``);
  }, 60_000);
});
