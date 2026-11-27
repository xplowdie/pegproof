import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, encodeFunctionData, parseAbi, padHex, toHex, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTickFast } from './runtick-helper.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import { TRANSFER_TOPIC } from '../src/ingest.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/**
 * Fire drills driven through the real `runTick`, so they prove the wiring: a detector's output
 * reaches the alerts outbox. Detector logic is covered by detect-r0.test.ts
 * and detect-rules.test.ts. Every registry token except the scripted one or two gets a pre-seeded
 * baseline, because running the full registry through the per-token loop uncached drives more D1
 * round trips than this pool-workers session sustains (see tick.test.ts).
 */

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const ADBE_TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
const USER_A = '0x1111111111111111111111111111111111111a11';

const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });
const totalSupplySelector = encodeFunctionData({ abi: erc20, functionName: 'totalSupply' }).slice(0, 10).toLowerCase();
const BALANCE_OF_SELECTOR = encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [ZERO_ADDR as `0x${string}`] })
  .slice(0, 10)
  .toLowerCase();

const ANCHOR_NUM = 3_000_100n;
const CURSOR_SEED = 3_000_095n;
const NOW_OFF_HOUR = '2026-09-02T14:37:00.000Z';
// The due-gate is per-token snapshot age (HOURLY_STALE_MS=55min), so pre-seeded snapshots must be recent;
// fire drill 2 only needs PAST_TS < NOW_OFF_HOUR.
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
const ANCHOR_HASH = hash('fd-anchor');

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  // events_buckets/public_token_summary reference tokens(id) and are filled by each tick's materializer pass.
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
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

async function seedCursor(lastBlock: bigint, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(Number(lastBlock), lastBlockHash, '2026-09-02T14:00:00.000Z')
    .run();
}

/** Seeds the real registry with a baseline snapshot for every token except `excludeAddrs` (one db.batch),
 * so only the excluded tokens are due this off-hour tick. Also stamps `tokens.last_snapshot_ts`, which
 * takeSnapshots reads for the needs-baseline gate. */
async function seedRegistryExcept(excludeAddrs: readonly string[]): Promise<Map<string, number>> {
  const tokenIdByAddr = await seedTokens(env.DB);
  const exclude = new Set(excludeAddrs.map((a) => a.toLowerCase()));
  const others = REGISTRY.filter((e) => !exclude.has(e.address));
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
  return tokenIdByAddr;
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

function buildPubClient(logs: any[]) {
  return createPublicClient({
    transport: custom({
      request: async ({ method, params }: any) => {
        // resolveAnchors reads getBlock from `pinned` in alchemy-finalized mode.
        if (method === 'eth_getBlockByNumber') {
          throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
        }
        if (method === 'eth_getLogs') return logs;
        throw new Error(`unmocked method on pub client: ${method}`);
      },
    }),
  });
}

describe('fire drill 1: R2 mint outside known treasuries', () => {
  beforeEach(async () => {
    await resetDb();
    await seedCursor(CURSOR_SEED, hash('cursor'));
  });

  it('a mint to a non-treasury address produces a needs_review anomaly and a factual outbox alert', async () => {
    const tokenIdByAddr = await seedRegistryExcept([ADBE_ADDR]);
    const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;

    // Synthetic R2-triggering mint: ADBE is emission='treasury' with ADBE_TREASURY as its one
    // known treasury, but this mint lands on USER_A instead — exactly R2's trigger condition.
    const logs = [
      {
        address: ADBE_ADDR,
        blockHash: hash('block3000097'),
        blockNumber: numberToHex(3_000_097n),
        data: valueData(7n),
        logIndex: numberToHex(0n),
        topics: [TRANSFER_TOPIC, addrTopic(ZERO_ADDR), addrTopic(USER_A)],
        transactionHash: hash('tx-r2-mint'),
      },
    ];

    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            // resolveAnchors reads getBlock from here in alchemy-finalized mode.
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(ANCHOR_NUM - 10n), hash: hash('safe') };
              if (tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag/number on pinned client: ${JSON.stringify(params)}`);
            }
            if (method !== 'eth_call') throw new Error(`unmocked method on pinned client: ${method}`);
            const { to, data } = params[0];
            if ((to as string).toLowerCase() !== ADBE_ADDR) {
              throw new Error(`unexpected eth_call to non-due token ${to}`);
            }
            const selector = (data as string).slice(0, 10).toLowerCase();
            if (selector === totalSupplySelector) return u256(1_000_007n);
            if (selector === BALANCE_OF_SELECTOR) return u256(500_000n); // unaffected — mint bypassed the treasury
            throw new Error('execution reverted'); // multiplier: legitimate "no multiplier"
          },
        },
        // retryCount: 0 mirrors production's pinned-client config (chain.ts's PINNED_BATCH).
        { retryCount: 0 }
      ),
    });

    const pubClient = buildPubClient(logs);
    const clients: Clients = { pinned, logs: pubClient };
    const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
    expect(result.ok).toBe(true);

    const anomalies = ((await env.DB.prepare('SELECT * FROM anomalies WHERE token_id = ?').bind(adbeId).all()).results ?? []) as any[];
    expect(anomalies.length).toBe(1);
    expect(anomalies[0].rule).toBe('R2');
    expect(anomalies[0].state).toBe('needs_review');
    expect(anomalies[0].explanation).toMatch(/mint outside known emission set/); // wording from the emission/redemption role split (was "outside known treasuries")

    // The daily liveness message is not a detection alert; these drills are about what a finding queues.
    const outbox = ((await env.DB.prepare("SELECT * FROM alerts_outbox WHERE alert_type IS NOT 'collector_alive'").all()).results ?? []) as any[];
    expect(outbox.length).toBe(1);
    expect(outbox[0].severity).toBe('review');
    // Language protocol: factual, "unexplained ...", never accusatory.
    expect(outbox[0].message).toMatch(/^unexplained anomaly \(rule R2\) needs review/);
    expect(outbox[0].message).not.toMatch(/fraud|theft|steal|malicious|scam/i);
    expect(outbox[0].delivered).toBe(0); // outbox-only accepted state — no Telegram creds at deploy
  }, 60_000);
});

describe('fire drill 2: a deleted ledger event opens an R0 incident', () => {
  beforeEach(async () => {
    await resetDb();
    await seedCursor(CURSOR_SEED, hash('cursor'));
  });

  it('deleting one event between two same-era snapshots opens an R0 incident', async () => {
    const tokenIdByAddr = await seedRegistryExcept([ADBE_ADDR]);
    const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;

    // B1: an old baseline. The ledger between B1 and B2 reconciles exactly if both events survive:
    // mint 100 into the treasury, then issue 30 out to a user -> treasury +70, supply +100.
    await env.DB
      .prepare(
        `INSERT INTO balance_snapshots
           (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
         VALUES (?, ?, 3000050, ?, '500000', '1000000', NULL, 1, 1)`
      )
      .bind(adbeId, PAST_TS, hash('b1'))
      .run();

    await env.DB.batch([
      env.DB
        .prepare(
          `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
           VALUES (?, 3000060, ?, ?, 0, ?, ?, '100', 'mint')`
        )
        .bind(adbeId, hash('blk60'), hash('tx-mint'), ZERO_ADDR, ADBE_TREASURY),
      env.DB
        .prepare(
          `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
           VALUES (?, 3000070, ?, ?, 0, ?, ?, '30', 'issue')`
        )
        .bind(adbeId, hash('blk70'), hash('tx-issue'), ADBE_TREASURY, USER_A),
    ]);

    // The drill: delete the issue event. B2 (ts=NOW_OFF_HOUR, so detection treats ADBE as snapshotted
    // this tick) reflects the real chain balances, so the defect is on the collector side.
    await env.DB.prepare(`DELETE FROM events WHERE tx_hash = ?`).bind(hash('tx-issue')).run();

    await env.DB
      .prepare(
        `INSERT INTO balance_snapshots
           (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
         VALUES (?, ?, 3000090, ?, '500070', '1000100', NULL, 0, 1)`
      )
      .bind(adbeId, NOW_OFF_HOUR, hash('b2'))
      .run();
    // B2 is ADBE's latest seeded snapshot: last_snapshot_ts must be stamped or ADBE looks never-snapshotted,
    // and r0_pending_block is what puts ADBE in this tick's detector loop.
    await env.DB
      .prepare('UPDATE tokens SET last_snapshot_ts = ?, r0_pending_block = 3000090 WHERE id = ?')
      .bind(NOW_OFF_HOUR, adbeId)
      .run();

    // No new on-chain activity: every registry token already has a snapshot, so takeSnapshots is a
    // no-op and the pinned client is never called.
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            // resolveAnchors must succeed so the tick proceeds; eth_call is never reached.
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(ANCHOR_NUM - 10n), hash: hash('safe') };
              if (tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag/number on pinned client: ${JSON.stringify(params)}`);
            }
            throw new Error(`pinned client should not be called for ${method} — no token is due this tick`);
          },
        },
        { retryCount: 0 }
      ),
    });
    const pubClient = buildPubClient([]);
    const clients: Clients = { pinned, logs: pubClient };

    const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
    expect(result.ok).toBe(true);

    const incidents = ((await env.DB.prepare('SELECT * FROM integrity_incidents WHERE token_id = ?').bind(adbeId).all()).results ?? []) as any[];
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('r0a_divergence'); // treasury delta: snapshot +70 vs ledger +100 (issue missing)
    expect(incidents[0].resolved).toBe(0);

    // The daily liveness message is not a detection alert; these drills are about what a finding queues.
    const outbox = ((await env.DB.prepare("SELECT * FROM alerts_outbox WHERE alert_type IS NOT 'collector_alive'").all()).results ?? []) as any[];
    expect(outbox.length).toBe(1);
    expect(outbox[0].severity).toBe('incident');
    expect(outbox[0].message).toMatch(/^unexplained integrity incident \(r0a_divergence\)/);
  }, 60_000);
});
