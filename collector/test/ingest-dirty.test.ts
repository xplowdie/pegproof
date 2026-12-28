import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runTickFast } from './runtick-helper.js';
import { DIRTY_TOKENS_PER_TICK, DIRTY_ROWS_PER_TICK } from '../src/tick-constants.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import { writeChunk, TRANSFER_TOPIC, type TokenByAddr } from '../src/ingest.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/** R1/R2/R3/R5 must see events ingested via the `/__ingest` relay's writeChunk path, not just this tick's
 * own ingest() range: writeChunk marks `ingest_dirty` and runTick reads it. These tests drive the real
 * runTick and simulate the relay by calling writeChunk directly, never ingest(). */

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const ADBE_TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
const OUTSIDE_ADDR = '0x9999999999999999999999999999999999999a99'; // not a known treasury
const CANDIDATE_ADDR = '0x8888888888888888888888888888888888888a88'; // R5 mint recipient

// Picked from the live registry's currently 'unknown'-emission tokens: attribute-emission.mjs can move a
// token to 'treasury', which would break the R5-dependent tests if the tickers were hardcoded.
const UNKNOWN_EMISSION_TOKENS = REGISTRY.filter((e) => e.emission === 'unknown');
if (UNKNOWN_EMISSION_TOKENS.length < 2) {
  throw new Error('ingest-dirty.test.ts needs at least 2 unknown-emission REGISTRY tokens to run (R5/race fixtures)');
}
const UNKNOWN_TOKEN_A = UNKNOWN_EMISSION_TOKENS[0].address; // (c)'s R5/R1 sub-tests, and the race test
const UNKNOWN_TOKEN_A_DECIMALS = UNKNOWN_EMISSION_TOKENS[0].decimals; // R1's floor is decimals-scaled — never hardcode 10n**18n here
const UNKNOWN_TOKEN_B = UNKNOWN_EMISSION_TOKENS[1].address; // (d)'s two-different-tokens union test

const PAST_TS = '2026-09-03T00:00:00.000Z';
const NOW_OFF_HOUR = '2026-09-04T14:37:00.000Z';

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}
function addrTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}
function valueData(v: bigint): string {
  return '0x' + v.toString(16).padStart(64, '0');
}

function rawLog(opts: { address: string; from: string; to: string; tx: string; logIndex: bigint; value: bigint; block: bigint }) {
  return {
    address: opts.address,
    blockHash: hash('block' + opts.block.toString()),
    blockNumber: numberToHex(opts.block),
    data: valueData(opts.value),
    logIndex: numberToHex(opts.logIndex),
    topics: [TRANSFER_TOPIC, addrTopic(opts.from), addrTopic(opts.to)],
    transactionHash: hash(opts.tx),
  };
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
  // events_buckets/public_token_summary reference tokens(id) and are populated by step 6b; clear before
  // 'tokens'.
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
    'dirty_deferred',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

async function seedCursor(lastBlock: bigint, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(Number(lastBlock), lastBlockHash, PAST_TS)
    .run();
}

/** Pre-seeds a baseline snapshot for every REGISTRY token except the ones named, so takeSnapshots'
 * needs-baseline pass is a no-op for the rest. Also stamps `tokens.last_snapshot_ts`, which that pass
 * reads. */
async function seedBaselinesExcept(...skipAddrs: string[]): Promise<Map<string, number>> {
  const tokenIdByAddr = await seedTokens(env.DB);
  const skip = new Set(skipAddrs.map((a) => a.toLowerCase()));
  const others = REGISTRY.filter((e) => !skip.has(e.address));
  const statements = others.flatMap((e) => {
    const id = tokenIdByAddr.get(e.address)!;
    return [
      env.DB
        .prepare(
          `INSERT INTO balance_snapshots
             (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
           VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
        )
        .bind(id, PAST_TS, hash('preseed-' + id)),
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

async function anomalyCount(tokenId: number, rule?: string): Promise<number> {
  const sql = rule
    ? 'SELECT COUNT(*) as n FROM anomalies WHERE token_id = ? AND rule = ?'
    : 'SELECT COUNT(*) as n FROM anomalies WHERE token_id = ?';
  const row = (await env.DB.prepare(sql).bind(...(rule ? [tokenId, rule] : [tokenId])).first()) as any;
  return row.n as number;
}

async function dirtyRowCount(tokenId: number): Promise<number> {
  const row = (await env.DB.prepare('SELECT COUNT(*) as n FROM ingest_dirty WHERE token_id = ?').bind(tokenId).first()) as any;
  return row.n as number;
}

/** Reads a token's `dirty_deferred` entry, if any: the per-token table of work still waiting for a
 * detector pass. */
async function deferredRow(tokenId: number): Promise<{ from_block: number; to_block: number } | null> {
  const row = (await env.DB.prepare('SELECT from_block, to_block FROM dirty_deferred WHERE token_id = ?').bind(tokenId).first()) as any;
  return row ?? null;
}

async function watermark(consumer: string): Promise<number | null> {
  const row = (await env.DB.prepare('SELECT last_id FROM dirty_watermarks WHERE consumer = ?').bind(consumer).first()) as any;
  return row ? (row.last_id as number) : null;
}

async function maxDirtyId(): Promise<number | null> {
  const row = (await env.DB.prepare('SELECT MAX(id) as m FROM ingest_dirty').first()) as any;
  return row?.m ?? null;
}

async function dirtyRows(tokenId: number): Promise<{ from_block: number; to_block: number }[]> {
  // `env` (cloudflare:test) is `any`, so the shape is asserted via the return type annotation.
  const result = (await env.DB.prepare('SELECT from_block, to_block FROM ingest_dirty WHERE token_id = ?').bind(tokenId).all()) as any;
  return result.results ?? [];
}

/**
 * R1's sparse path is off: a candidate against an empty history (n=0 < R1_HISTORY_MIN_N) never flags.
 * This seeds a mature (n=R1_HISTORY_MIN_N=50) same-(token,kind) background directly into `events`, as
 * prior history outside any tick's dirty range, so a later candidate can clear both r1Evaluate's floor
 * and its z-score gate through the real tick path. 25 @ 9x unit + 25 @ 11x unit gives mean=10, std=1,
 * historic max=11, floor = R1_FLOOR_MULTIPLIER(3) x 11 = 33x unit, so callers size candidates at 40x unit
 * or more. `blockBase`/`txSeed` must be distinct per call within a test. Returns the unit value
 * (10^decimals).
 */
async function seedR1MatureBackground(
  tokenId: number,
  kind: string,
  fromAddr: string,
  toAddr: string,
  decimals: number,
  blockBase: number,
  txSeed: string
): Promise<bigint> {
  const unit = 10n ** BigInt(decimals);
  const statements = [];
  for (let i = 0; i < 25; i++) {
    statements.push(
      env.DB
        .prepare(
          `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(tokenId, blockBase + i, hash(`${txSeed}-lo-block-${i}`), hash(`${txSeed}-lo-${i}`), i, fromAddr.toLowerCase(), toAddr.toLowerCase(), (9n * unit).toString(), kind)
    );
  }
  for (let i = 0; i < 25; i++) {
    statements.push(
      env.DB
        .prepare(
          `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(tokenId, blockBase + 1000 + i, hash(`${txSeed}-hi-block-${i}`), hash(`${txSeed}-hi-${i}`), i, fromAddr.toLowerCase(), toAddr.toLowerCase(), (11n * unit).toString(), kind)
    );
  }
  await env.DB.batch(statements);
  return unit;
}

describe('ingest_dirty — R1/R2/R3/R5 blind to relay-ingested events', () => {
  const ANCHOR_NUM = 5_000_100n;
  const ANCHOR_HASH = hash('dirty-anchor');

  /** Every getBlock call answers with ANCHOR_NUM; no eth_getLogs traffic unless a test overrides it. */
  function buildAnchorOnlyPinnedClient() {
    return createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe' || tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag: ${JSON.stringify(params)}`);
            }
            throw new Error(`unmocked method: ${method}`);
          },
        },
        { retryCount: 0 }
      ),
    });
  }

  describe('(a)+(b) relay-only ingestion via writeChunk: the next runTick sees the dirty token and clears its markers', () => {
    beforeEach(async () => {
      await resetDb();
    });

    it('an R2 anomaly fires for a relay-ingested mint outside the known treasury, and the ingest_dirty row is gone afterward', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(ADBE_ADDR);
      const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;

      // Cursor starts one block behind where the "relay" will advance it to.
      await seedCursor(4_999_990n, hash('cursor-before-relay'));

      const relayTokenByAddr: TokenByAddr = new Map([[ADBE_ADDR, { id: adbeId, treasuries: [ADBE_TREASURY] }]]);
      const mintOutsideTreasury = rawLog({
        address: ADBE_ADDR,
        from: ZERO_ADDR,
        to: OUTSIDE_ADDR,
        tx: 'tx-relay-mint',
        logIndex: 0n,
        value: 10n,
        block: 4_999_995n,
      });
      // Simulates the /__ingest relay's POST handler: calls writeChunk directly, never ingest(). Simulates
      // the /__ingest relay's POST handler: writeChunk directly, never ingest(). The cursor lands at the
      // anchor, so this tick's own ingest() is a no-op (chunks:0) and finds nothing for ADBE.
      const writeResult = await writeChunk(env.DB, relayTokenByAddr, [mintOutsideTreasury], 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);
      expect(writeResult).toEqual({ inserted: 1, conflict: false });
      expect(await dirtyRowCount(adbeId)).toBe(1); // marker present before the tick runs

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

      expect(result.ok).toBe(true);
      expect(result.note).toMatch(/detectors ran for 1 token/); // ADBE, and only ADBE

      expect(await anomalyCount(adbeId, 'R2')).toBe(1); // (a): the relay-ingested event reached the detector
      expect(await dirtyRowCount(adbeId)).toBe(0); // (b): marker cleared after successful processing
    }, 60_000);
  });

  describe('(c) crash-safe reprocessing: a dirty marker that survives a crash is reprocessed by the next tick', () => {
    beforeEach(async () => {
      await resetDb();
    });

    it('R5 (already deduped against anomalies): reprocessing the identical range produces NO duplicate', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const tokenAId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(4_999_990n, hash('cursor-before-relay-r5'));

      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: tokenAId, treasuries: [] }]]);
      // 3 mints to the same address within the R5 window -> crosses the threshold.
      const logs = [0n, 1n, 2n].map((i) =>
        rawLog({ address: UNKNOWN_TOKEN_A, from: ZERO_ADDR, to: CANDIDATE_ADDR, tx: `tx-r5-mint-${i}`, logIndex: i, value: 1n, block: 4_999_995n })
      );
      await writeChunk(env.DB, relayTokenByAddr, logs, 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const first = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(first.ok).toBe(true);
      expect(await anomalyCount(tokenAId, 'R5')).toBe(1);
      expect(await dirtyRowCount(tokenAId)).toBe(0); // cleared after success

      // Simulate "the tick died right after runRules succeeded but before the DELETE committed":
      // re-insert the identical marker the crash would have left behind.
      await env.DB.prepare('INSERT INTO ingest_dirty (token_id, from_block, to_block) VALUES (?, ?, ?)')
        .bind(tokenAId, 4_999_991, Number(ANCHOR_NUM))
        .run();

      const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:37:00.000Z');
      expect(second.ok).toBe(true);
      expect(await anomalyCount(tokenAId, 'R5')).toBe(1); // still exactly 1 — R5's cross-run dedup held

      // The materializer runs after this tick's cleanup DELETE, so a row only it just caught up on is swept
      // by the next tick's cleanup (see the "(f) watermark mechanics" describe). A settling tick observes the
      // cleanup.
      const settling = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:38:00.000Z');
      expect(settling.ok).toBe(true);
      expect(await dirtyRowCount(tokenAId)).toBe(0);
    }, 60_000);

    it('R1 (already deduped against anomalies): reprocessing the identical range produces NO duplicate', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const tokenAId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(4_999_990n, hash('cursor-before-relay-r1'));

      // R1's sparse path is off, so seedR1MatureBackground gives a real n=50 'burn' history; the trigger burn
      // then clears both the floor and z-score gates through the real tick path.
      const unit = await seedR1MatureBackground(tokenAId, 'burn', OUTSIDE_ADDR, ZERO_ADDR, UNKNOWN_TOKEN_A_DECIMALS, 4_000_000, 'r1-dedup-bg');

      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: tokenAId, treasuries: [] }]]);
      // Trigger: 40x unit — clears the 33x-unit floor (R1_FLOOR_MULTIPLIER x historic max 11) AND
      // z = (40-10)/1 = 30 > R1_Z_THRESHOLD, against the 50-event background seeded above.
      const burn = rawLog({
        address: UNKNOWN_TOKEN_A,
        from: OUTSIDE_ADDR,
        to: ZERO_ADDR,
        tx: 'tx-r1-burn',
        logIndex: 0n,
        value: 40n * unit,
        block: 4_999_995n,
      });
      await writeChunk(env.DB, relayTokenByAddr, [burn], 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const first = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(first.ok).toBe(true);
      expect(await anomalyCount(tokenAId, 'R1')).toBe(1);
      expect(await dirtyRowCount(tokenAId)).toBe(0);

      // Simulate the same crash-recovery scenario as the R5 test above.
      await env.DB.prepare('INSERT INTO ingest_dirty (token_id, from_block, to_block) VALUES (?, ?, ?)')
        .bind(tokenAId, 4_999_991, Number(ANCHOR_NUM))
        .run();

      const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:37:00.000Z');
      expect(second.ok).toBe(true);
      // R1 anchors each draft to its trigger event's (trigger_tx_hash, trigger_log_index) and skips the
      // insert when that (token_id, rule, trigger_tx_hash, trigger_log_index) row exists, so reprocessing
      // adds no row.
      expect(await anomalyCount(tokenAId, 'R1')).toBe(1); // still exactly 1 — R1's cross-run dedup held

      // Same materializer cleanup lag as the R5 test above: a settling tick observes the row disappear.
      const settling = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:38:00.000Z');
      expect(settling.ok).toBe(true);
      expect(await dirtyRowCount(tokenAId)).toBe(0);
    }, 60_000);
  });

  describe('(d) union: own ingest() range and pre-existing relay dirty markers both feed the detector loop', () => {
    const ADBE_ANCHOR_NUM = 6_000_100n;
    const ADBE_ANCHOR_HASH = hash('union-anchor');
    const ADBE_CURSOR_SEED = 6_000_095n; // 5 blocks behind anchor -> this tick's own ingest() does real work

    function buildOwnIngestClients() {
      const pub = createPublicClient({
        transport: custom({
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              throw new Error(`resolveAnchors must not call logs for getBlock in alchemy-finalized mode: ${JSON.stringify(params)}`);
            }
            if (method === 'eth_getLogs') {
              // ADBE: a mint outside the known treasury -> R2, via THIS tick's own ingest().
              return [
                rawLog({ address: ADBE_ADDR, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: 'tx-own-ingest-mint', logIndex: 0n, value: 7n, block: 6_000_097n }),
              ];
            }
            throw new Error(`unmocked method on logs client: ${method}`);
          },
        }),
      });
      const pinned = createPublicClient({
        transport: custom(
          {
            request: async ({ method, params }: any) => {
              if (method === 'eth_getBlockByNumber') {
                const tag = params[0];
                if (tag === 'safe') return { number: numberToHex(ADBE_ANCHOR_NUM - 10n), hash: hash('union-safe') };
                if (tag === 'finalized') return { number: numberToHex(ADBE_ANCHOR_NUM), hash: ADBE_ANCHOR_HASH };
                throw new Error(`unexpected tag: ${JSON.stringify(params)}`);
              }
              throw new Error(`unmocked eth_call on pinned client: ${method}`);
            },
          },
          { retryCount: 0 }
        ),
      });
      return { pinned, logs: pub } as Clients;
    }

    beforeEach(async () => {
      await resetDb();
    });

    it('ADBE (own ingest) and GOOGL (pre-existing relay marker from a disjoint range) are both covered by one tick', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(ADBE_ADDR, UNKNOWN_TOKEN_B);
      const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;
      const tokenBId = tokenIdByAddr.get(UNKNOWN_TOKEN_B)!;

      // A relay POST that landed before this tick, in a range disjoint from (below) this tick's own ingest(),
      // so the union covers a token this tick's ingest() never touches. Called via writeChunk before
      // seedCursor, so its cursor CAS no-ops (no cursors row yet); the events and the dirty marker still land
      // in one batch.
      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_B, { id: tokenBId, treasuries: [] }]]);
      const googlMints = [0n, 1n, 2n].map((i) =>
        rawLog({ address: UNKNOWN_TOKEN_B, from: ZERO_ADDR, to: CANDIDATE_ADDR, tx: `tx-union-googl-${i}`, logIndex: i, value: 1n, block: 5_000_000n + i })
      );
      await writeChunk(env.DB, relayTokenByAddr, googlMints, 5_000_000n, 5_000_002n, hash('googl-relay-chunk'));
      expect(await dirtyRowCount(tokenBId)).toBe(1); // marker present before the tick runs

      await seedCursor(ADBE_CURSOR_SEED, hash('union-cursor'));

      const clients = buildOwnIngestClients();
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

      expect(result.ok).toBe(true);
      expect(result.note).toMatch(/detectors ran for 2 token/); // ADBE (own ingest) + GOOGL (dirty marker)

      expect(await anomalyCount(adbeId, 'R2')).toBe(1); // from this tick's OWN ingest()
      expect(await anomalyCount(tokenBId, 'R5')).toBe(1); // from the PRE-EXISTING relay dirty marker
      expect(await dirtyRowCount(tokenBId)).toBe(0); // GOOGL's marker cleared too, in the same tick
    }, 60_000);

    it("a token dirty from both sources in one tick gets one collapsed range, one anomaly per source, and both rows cleaned", async () => {
      const tokenIdByAddr = await seedBaselinesExcept(ADBE_ADDR);
      const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;

      // Pre-existing relay marker: an older, disjoint range, like the GOOGL leg above but with ADBE so both
      // sources touch the same token_id. Called via writeChunk before seedCursor (no-op CAS, as above).
      const relayTokenByAddr: TokenByAddr = new Map([[ADBE_ADDR, { id: adbeId, treasuries: [ADBE_TREASURY] }]]);
      const preExistingMint = rawLog({
        address: ADBE_ADDR,
        from: ZERO_ADDR,
        to: OUTSIDE_ADDR,
        tx: 'tx-union-same-token-relay',
        logIndex: 0n,
        value: 3n,
        block: 5_000_000n,
      });
      await writeChunk(env.DB, relayTokenByAddr, [preExistingMint], 5_000_000n, 5_000_001n, hash('same-token-relay-chunk'));
      expect(await dirtyRowCount(adbeId)).toBe(1); // pre-existing marker present before the tick runs

      await seedCursor(ADBE_CURSOR_SEED, hash('union-same-token-cursor'));

      // buildOwnIngestClients() returns a mint outside the treasury for ADBE at block 6_000_097, which this
      // tick's ingest() writes as a second ingest_dirty row for the same token (from_block = 6_000_096).
      const clients = buildOwnIngestClients();
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

      expect(result.ok).toBe(true);
      // One token counted once despite two ingest_dirty rows: the detector loop groups by token_id first.
      expect(result.note).toMatch(/detectors ran for 1 token/);

      // Both mints fall inside the one collapsed [MIN(from_block), MAX(to_block)] = [5_000_000, 6_000_100]
      // range, so one events query reads both and both R2-triggering events reach runRules.
      expect(await anomalyCount(adbeId, 'R2')).toBe(2);
      // Cleanup deletes rows with from_block <= maxFromBlockRead = 6_000_096, which covers both rows
      // (5_000_000 and 6_000_096).
      expect(await dirtyRowCount(adbeId)).toBe(0);
    }, 60_000);
  });

  describe('(e) race safety: the cleanup DELETE does not sweep a chunk written after the dirty SELECT', () => {
    beforeEach(async () => {
      await resetDb();
    });

    it('a new relay chunk for the same token, written between the dirty SELECT and the DELETE, survives and is processed next tick', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const tokenAId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(4_999_990n, hash('cursor-before-race'));

      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: tokenAId, treasuries: [] }]]);

      // R1's sparse path is off, so each of firstBurn and secondMint gets its own mature (n=50) same-kind
      // background. secondMint's goes to a different recipient so it cannot inflate R5's per-recipient count.
      const burnUnit = await seedR1MatureBackground(tokenAId, 'burn', OUTSIDE_ADDR, ZERO_ADDR, UNKNOWN_TOKEN_A_DECIMALS, 4_000_000, 'race-burn-bg');
      const mintUnit = await seedR1MatureBackground(tokenAId, 'mint', ZERO_ADDR, CANDIDATE_ADDR, UNKNOWN_TOKEN_A_DECIMALS, 4_100_000, 'race-mint-bg');

      // First chunk: what this tick's initial dirty SELECT reads. R1 (not R2: UNKNOWN_TOKEN_A's emission is
      // 'unknown' and R2 needs 'treasury') fires on a burn clearing the 33x-unit floor and z-score.
      const firstBurn = rawLog({
        address: UNKNOWN_TOKEN_A,
        from: OUTSIDE_ADDR,
        to: ZERO_ADDR,
        tx: 'tx-race-first',
        logIndex: 0n,
        value: 40n * burnUnit,
        block: 4_999_995n,
      });
      await writeChunk(env.DB, relayTokenByAddr, [firstBurn], 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);
      expect(await dirtyRowCount(tokenAId)).toBe(1);

      // The second chunk simulates a /__ingest POST for the same token after this tick's dirty SELECT but
      // before its per-token DELETE. Its from_block (ANCHOR_NUM + 1) is the only value writeChunk's cursor
      // CAS accepts.
      const RACE_FROM = ANCHOR_NUM + 1n;
      const RACE_TO = ANCHOR_NUM + 2n;
      const RACE_HASH = hash('race-second-chunk');
      // A MINT (from=ZERO_ADDR), deliberately a different classify() kind from firstBurn: its row lands in
      // `events` before runRules runs for token A, and R1's floor scales with the historic max per
      // (token,kind), so a second burn would inflate firstBurn's own floor and suppress the flag this test
      // asserts.
      const secondMint = rawLog({
        address: UNKNOWN_TOKEN_A,
        from: ZERO_ADDR,
        to: OUTSIDE_ADDR,
        tx: 'tx-race-second',
        logIndex: 0n,
        value: 40n * mintUnit,
        block: RACE_FROM,
      });

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };

      // Monkey-patch env.DB.prepare to inject the race: the first statement whose SQL is the cleanup DELETE
      // has its .bind(...).run() wrapped so the concurrent writeChunk lands just before the real DELETE.
      const originalPrepare = env.DB.prepare.bind(env.DB);
      let injected = false;
      (env.DB as any).prepare = (sql: string) => {
        const stmt = originalPrepare(sql);
        if (!injected && sql.includes('DELETE FROM ingest_dirty')) {
          injected = true;
          const originalBind = stmt.bind.bind(stmt);
          (stmt as any).bind = (...args: any[]) => {
            const bound = originalBind(...args);
            const originalRun = bound.run.bind(bound);
            (bound as any).run = async () => {
              await writeChunk(env.DB, relayTokenByAddr, [secondMint], RACE_FROM, RACE_TO, RACE_HASH);
              return originalRun();
            };
            return bound;
          };
        }
        return stmt;
      };

      let result;
      try {
        result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      } finally {
        (env.DB as any).prepare = originalPrepare;
      }

      expect(result.ok).toBe(true);
      expect(await anomalyCount(tokenAId, 'R1')).toBe(1); // only the FIRST burn was read this tick

      // The core assertion: the race-injected marker was not swept up by this tick's DELETE.
      const survivingRows = await dirtyRows(tokenAId);
      expect(survivingRows).toHaveLength(1);
      expect(survivingRows[0].from_block).toBe(Number(RACE_FROM));
      expect(survivingRows[0].to_block).toBe(Number(RACE_TO));

      // It is reprocessable, not just un-deleted: the next tick picks it up and clears it.
      const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:37:00.000Z');
      expect(second.ok).toBe(true);
      expect(await anomalyCount(tokenAId, 'R1')).toBe(2); // second event (the race-injected mint) now processed too
      expect(await dirtyRowCount(tokenAId)).toBe(0);
    }, 60_000);
  });

  describe('(f) watermark mechanics', () => {
    beforeEach(async () => {
      await resetDb();
    });

    it("a successful tick advances the 'detectors' watermark to exactly the max ingest_dirty id it read, and the cleanup DELETE removes that row", async () => {
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const tokenAId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(4_999_990n, hash('cursor-wm-1'));

      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: tokenAId, treasuries: [] }]]);
      const burn = rawLog({
        address: UNKNOWN_TOKEN_A,
        from: OUTSIDE_ADDR,
        to: ZERO_ADDR,
        tx: 'tx-wm-1',
        logIndex: 0n,
        value: 10n ** BigInt(UNKNOWN_TOKEN_A_DECIMALS),
        block: 4_999_995n,
      });
      await writeChunk(env.DB, relayTokenByAddr, [burn], 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);
      const insertedId = await maxDirtyId();
      expect(insertedId).not.toBeNull();
      expect(await watermark('detectors')).toBeNull(); // no watermark row yet — nothing has ever advanced

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(result.ok).toBe(true);

      expect(await watermark('detectors')).toBe(insertedId); // advanced to exactly what this tick read
      expect(await dirtyRowCount(tokenAId)).toBe(0); // cleaned up in the same tick
    }, 60_000);

    it('a tick with nothing in ingest_dirty writes no watermark row', async () => {
      await seedBaselinesExcept();
      await seedCursor(ANCHOR_NUM, hash('cursor-wm-empty')); // cursor already at anchor -> ingest() is a no-op, nothing dirty

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(result.ok).toBe(true);

      expect(await watermark('detectors')).toBeNull(); // still no row — nothing to advance past
    }, 60_000);

    it('two ticks in a row: the watermark strictly advances across ticks as new dirty rows arrive, never regressing', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const tokenAId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(4_999_990n, hash('cursor-wm-2'));

      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: tokenAId, treasuries: [] }]]);
      const floor = 10n ** BigInt(UNKNOWN_TOKEN_A_DECIMALS);
      const firstBurn = rawLog({ address: UNKNOWN_TOKEN_A, from: OUTSIDE_ADDR, to: ZERO_ADDR, tx: 'tx-wm-2a', logIndex: 0n, value: floor, block: 4_999_995n });
      await writeChunk(env.DB, relayTokenByAddr, [firstBurn], 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const first = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(first.ok).toBe(true);
      const watermarkAfterFirst = await watermark('detectors');
      expect(watermarkAfterFirst).not.toBeNull();

      // A second, later relay chunk for the same token — a NEW dirty row, necessarily a higher id.
      const secondBurn = rawLog({ address: UNKNOWN_TOKEN_A, from: OUTSIDE_ADDR, to: ZERO_ADDR, tx: 'tx-wm-2b', logIndex: 0n, value: floor * 2n, block: ANCHOR_NUM + 5n });
      await writeChunk(env.DB, relayTokenByAddr, [secondBurn], ANCHOR_NUM + 1n, ANCHOR_NUM + 10n, hash('wm-2-second-chunk'));

      const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:37:00.000Z');
      expect(second.ok).toBe(true);
      const watermarkAfterSecond = await watermark('detectors');
      expect(watermarkAfterSecond).toBeGreaterThan(watermarkAfterFirst!); // strictly advanced, never regressed

      // The materializer pass runs after this tick's cleanup DELETE (an isolated failure domain), so this
      // tick's own row is only removed by the next tick's cleanup, as in the "NOT cleaned up until EVERY
      // registered consumer" test below. A third, settling tick observes the row disappear.
      const settling = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:38:00.000Z');
      expect(settling.ok).toBe(true);
      expect(await dirtyRowCount(tokenAId)).toBe(0); // both rounds cleaned up, by the settling tick
    }, 60_000);

    it('a row is not cleaned up until every registered consumer has passed it', async () => {
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const tokenAId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(4_999_990n, hash('cursor-wm-3'));

      const relayTokenByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: tokenAId, treasuries: [] }]]);
      const burn = rawLog({
        address: UNKNOWN_TOKEN_A,
        from: OUTSIDE_ADDR,
        to: ZERO_ADDR,
        tx: 'tx-wm-3',
        logIndex: 0n,
        value: 10n ** BigInt(UNKNOWN_TOKEN_A_DECIMALS),
        block: 4_999_995n,
      });
      await writeChunk(env.DB, relayTokenByAddr, [burn], 4_999_991n, ANCHOR_NUM, ANCHOR_HASH);

      // Simulates a second consumer (materializeSummaries) that never advanced past id 0; the cleanup
      // DELETE's MIN(last_id) across all consumers must respect it.
      await env.DB.prepare("INSERT INTO dirty_watermarks (consumer, last_id) VALUES ('materializeSummaries', 0)").run();

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(result.ok).toBe(true);

      expect(await watermark('detectors')).not.toBeNull(); // detectors DID advance past this row
      expect(await watermark('materializeSummaries')).toBe(0); // untouched — this consumer isn't detectors' code path
      // The row itself must SURVIVE the cleanup — the second consumer hasn't read it yet.
      expect(await dirtyRowCount(tokenAId)).toBe(1);
    }, 60_000);
  });

  describe('(g) DIRTY_TOKENS_PER_TICK cap and dirty_deferred', () => {
    beforeEach(async () => {
      await resetDb();
    });

    it('over DIRTY_TOKENS_PER_TICK dirty tokens: only the cap gets a detector pass, the rest are deferred and cleared next tick', async () => {
      const N = DIRTY_TOKENS_PER_TICK + 2; // 10 — enough to force exactly 2 deferrals
      // Baselines for every REGISTRY token; the stale-refresh reads all fail against the anchor-only mock, so
      // none enter activeTokenIds via `snapRows`, isolating the assertion to the dirty-token cap.
      const tokenIdByAddr = await seedBaselinesExcept();
      const testTokens = REGISTRY.slice(0, N);

      // One dirty row per token via writeChunk, in sequence so ids increase (a FIFO order for brand-new-token
      // priority). Before seedCursor, so each cursor CAS no-ops (no `cursors` row yet).
      for (let i = 0; i < N; i++) {
        const entry = testTokens[i];
        const id = tokenIdByAddr.get(entry.address)!;
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const block = 4_999_990n + BigInt(i);
        const log = rawLog({ address: entry.address, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: `tx-cap-${i}`, logIndex: 0n, value: 1n, block });
        await writeChunk(env.DB, tokenByAddr, [log], block, block, hash(`cap-chunk-${i}`));
      }

      await seedCursor(ANCHOR_NUM, hash('cursor-cap-noop')); // this tick's own ingest() is a genuine no-op

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

      expect(result.ok).toBe(true);
      expect(result.note).toMatch(new RegExp(`detectors ran for ${DIRTY_TOKENS_PER_TICK} token`));
      expect(result.note).toMatch(new RegExp(`2 token\\(s\\) still deferred \\(cap=${DIRTY_TOKENS_PER_TICK}\\)`));

      // The watermark always advances over a bounded read: all 10 rows are gone from ingest_dirty.
      for (let i = 0; i < N; i++) {
        expect(await dirtyRowCount(tokenIdByAddr.get(testTokens[i].address)!)).toBe(0);
      }
      // The first DIRTY_TOKENS_PER_TICK tokens (ordered by earliest row id, i.e. REGISTRY order) were
      // processed and have no dirty_deferred entry; the last 2 got one carrying their interval.
      for (let i = 0; i < DIRTY_TOKENS_PER_TICK; i++) {
        expect(await deferredRow(tokenIdByAddr.get(testTokens[i].address)!)).toBeNull();
      }
      for (let i = DIRTY_TOKENS_PER_TICK; i < N; i++) {
        const id = tokenIdByAddr.get(testTokens[i].address)!;
        const block = Number(4_999_990n + BigInt(i));
        expect(await deferredRow(id)).toEqual({ from_block: block, to_block: block });
      }

      // Next tick: nothing new in ingest_dirty, so the 2 deferred tokens get processed and their rows
      // cleared.
      const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:37:00.000Z');
      expect(second.ok).toBe(true);
      expect(second.note).toMatch(/detectors ran for 2 token/);
      expect(second.note).not.toMatch(/deferred/);
      for (let i = DIRTY_TOKENS_PER_TICK; i < N; i++) {
        expect(await deferredRow(tokenIdByAddr.get(testTokens[i].address)!)).toBeNull();
      }
    }, 60_000);

    it('exactly DIRTY_TOKENS_PER_TICK dirty tokens: none are deferred and the watermark advances over the full read', async () => {
      const N = DIRTY_TOKENS_PER_TICK;
      const tokenIdByAddr = await seedBaselinesExcept();
      const testTokens = REGISTRY.slice(0, N);

      for (let i = 0; i < N; i++) {
        const entry = testTokens[i];
        const id = tokenIdByAddr.get(entry.address)!;
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const block = 4_999_990n + BigInt(i);
        const log = rawLog({ address: entry.address, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: `tx-exact-${i}`, logIndex: 0n, value: 1n, block });
        await writeChunk(env.DB, tokenByAddr, [log], block, block, hash(`exact-chunk-${i}`));
      }
      await seedCursor(ANCHOR_NUM, hash('cursor-exact-noop'));

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

      expect(result.ok).toBe(true);
      expect(result.note).toMatch(new RegExp(`detectors ran for ${DIRTY_TOKENS_PER_TICK} token`));
      expect(result.note).not.toMatch(/deferred/);
      for (let i = 0; i < N; i++) {
        expect(await dirtyRowCount(tokenIdByAddr.get(testTokens[i].address)!)).toBe(0);
        expect(await deferredRow(tokenIdByAddr.get(testTokens[i].address)!)).toBeNull();
      }
    }, 60_000);

    it('a deferred token touched by a fresh dirty row gets its full old+new interval examined in one pass', async () => {
      // DIRTY_TOKENS_PER_TICK+1 tokens: the last (FIFO) is tracked and deferred in tick 1 with its one row at block
      // 100. Both tracked events are burns on an unknown-emission token, so R1 flags each with no cross-kind
      // interference, which makes the anomaly count a clean "examined exactly once" signal. A mature (n=50)
      // 'burn' background is seeded first (seedR1MatureBackground). In tick 2 runR1 excludes all of a call's own
      // same-kind events, so firstBurn and secondBurn are both judged against the same 50-event background.
      const N = DIRTY_TOKENS_PER_TICK + 1;
      const tokenIdByAddr = await seedBaselinesExcept(UNKNOWN_TOKEN_A);
      const trackedId = tokenIdByAddr.get(UNKNOWN_TOKEN_A)!;
      await seedCursor(ANCHOR_NUM, hash('cursor-merge-noop'));

      const fillerTokens = REGISTRY.filter((e) => e.address !== UNKNOWN_TOKEN_A).slice(0, N - 1);
      for (let i = 0; i < fillerTokens.length; i++) {
        const entry = fillerTokens[i];
        const id = tokenIdByAddr.get(entry.address)!; // seedBaselinesExcept's own seedTokens() call already covers every REGISTRY token
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const block = 4_999_990n + BigInt(i);
        const log = rawLog({ address: entry.address, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: `tx-filler-${i}`, logIndex: 0n, value: 1n, block });
        await writeChunk(env.DB, tokenByAddr, [log], block, block, hash(`filler-chunk-${i}`));
      }
      const unit = await seedR1MatureBackground(trackedId, 'burn', OUTSIDE_ADDR, ZERO_ADDR, UNKNOWN_TOKEN_A_DECIMALS, 100_000, 'merge-bg');

      // The tracked token's first dirty row is the last (highest id) of the batch, so it is the one deferred
      // when the cap (8) bites on these N=9 tokens.
      const trackedByAddr: TokenByAddr = new Map([[UNKNOWN_TOKEN_A, { id: trackedId, treasuries: [] }]]);
      const firstBlock = 4_999_990n + BigInt(fillerTokens.length);
      const firstBurn = rawLog({ address: UNKNOWN_TOKEN_A, from: OUTSIDE_ADDR, to: ZERO_ADDR, tx: 'tx-merge-first', logIndex: 0n, value: 40n * unit, block: firstBlock });
      await writeChunk(env.DB, trackedByAddr, [firstBurn], firstBlock, firstBlock, hash('merge-chunk-first'));

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const first = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(first.ok).toBe(true);
      expect(first.note).toMatch(/1 token\(s\) still deferred/);
      expect(await deferredRow(trackedId)).toEqual({ from_block: Number(firstBlock), to_block: Number(firstBlock) });
      expect(await anomalyCount(trackedId, 'R1')).toBe(0); // deferred whole — not examined yet at all

      // Before the tracked token's next turn a second, new dirty row lands for it in a disjoint, later block.
      // It is the only dirty content this tick and, being previously deferred, has top priority.
      const secondBlock = firstBlock + 1000n;
      const secondBurn = rawLog({ address: UNKNOWN_TOKEN_A, from: OUTSIDE_ADDR, to: ZERO_ADDR, tx: 'tx-merge-second', logIndex: 0n, value: 45n * unit, block: secondBlock });
      await writeChunk(env.DB, trackedByAddr, [secondBurn], secondBlock, secondBlock, hash('merge-chunk-second'));

      const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-04T15:37:00.000Z');
      expect(second.ok).toBe(true);
      expect(second.note).toMatch(/detectors ran for 1 token/);
      expect(second.note).not.toMatch(/deferred/);
      expect(await deferredRow(trackedId)).toBeNull(); // cleared — fully processed this tick

      // The old (deferred) and the new event were each examined exactly once: two anomalies, not one or
      // three.
      expect(await anomalyCount(trackedId, 'R1')).toBe(2);
    }, 60_000);

    // Every tick's note must carry the real cost counters (`d1_statements`, `wall_ms`); the calibration of
    // DIRTY_TOKENS_PER_TICK/DIRTY_ROWS_PER_TICK/STALE_REFRESH_CAP_TOKENS is not rerun here since the numbers
    // drift.
    it('the tick note carries d1_statements and wall_ms counters (cost instrumentation)', async () => {
      const tokenIdByAddr = await seedBaselinesExcept();
      await seedCursor(ANCHOR_NUM, hash('cursor-budget-note'));
      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(result.ok).toBe(true);
      expect(result.note).toMatch(/d1_statements=\d+ wall_ms=\d+/);
      void tokenIdByAddr;
    }, 60_000);

    it('deferred-token priority is by age (from_block), not token_id, so an older higher-id token wins over a newer lower-id one', async () => {
      const tokenIdByAddr = await seedBaselinesExcept();
      await seedCursor(ANCHOR_NUM, hash('cursor-starvation-noop')); // this tick's own ingest() is a no-op — every active token comes from dirty_deferred alone

      const lowIdEntry = REGISTRY[0];
      const highIdEntry = REGISTRY[30]; // REGISTRY has 194 entries — comfortably a HIGHER token_id than REGISTRY[0] in a fresh seed
      const lowId = tokenIdByAddr.get(lowIdEntry.address)!;
      const highId = tokenIdByAddr.get(highIdEntry.address)!;
      expect(highId).toBeGreaterThan(lowId); // the premise this test depends on

      // DIRTY_TOKENS_PER_TICK - 1 filler tokens, all older (smaller from_block) than either tracked token, so
      // they always get a slot and the last slot is a straight contest between lowId (newer) and highId
      // (older).
      const fillerEntries = REGISTRY.filter((e) => e !== lowIdEntry && e !== highIdEntry).slice(0, DIRTY_TOKENS_PER_TICK - 1);
      const statements = fillerEntries.map((e, i) =>
        env.DB
          .prepare('INSERT INTO dirty_deferred (token_id, from_block, to_block) VALUES (?, ?, ?)')
          .bind(tokenIdByAddr.get(e.address)!, 500 + i, 500 + i)
      );
      // highId: from_block 1000, older (deferred longer) than lowId's 2000 despite its larger token_id.
      statements.push(env.DB.prepare('INSERT INTO dirty_deferred (token_id, from_block, to_block) VALUES (?, 1000, 1000)').bind(highId));
      statements.push(env.DB.prepare('INSERT INTO dirty_deferred (token_id, from_block, to_block) VALUES (?, 2000, 2000)').bind(lowId));
      await env.DB.batch(statements);

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
      expect(result.ok).toBe(true);
      expect(result.note).toMatch(/1 token\(s\) still deferred/); // exactly one of {lowId, highId} loses the contest

      // The older (highId) token was processed and its deferred row cleared; the newer (lowId) token, despite
      // its smaller token_id, is still waiting.
      expect(await deferredRow(highId)).toBeNull();
      expect(await deferredRow(lowId)).toEqual({ from_block: 2000, to_block: 2000 });
    }, 60_000);
  });

  describe('(h) per-token isolation + capture commits before the detector loop', () => {
    beforeEach(async () => {
      await resetDb();
    });

    /** Intercepts the per-token `events` SELECT the detector loop issues, throwing for exactly one token_id;
     * every other call passes through to the real D1 binding. */
    function installEventsQueryFailureFor(tokenId: number): () => void {
      const originalPrepare = env.DB.prepare.bind(env.DB);
      (env.DB as any).prepare = (sql: string) => {
        const real = originalPrepare(sql);
        if (!sql.includes('FROM events WHERE token_id')) return real;
        return new Proxy(real, {
          get(target: any, prop: string | symbol, receiver: any) {
            if (prop === 'bind') {
              return (...args: unknown[]) => {
                if (args[0] === tokenId) {
                  throw new Error(`simulated D1 failure reading events for token ${tokenId}`);
                }
                return (Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown).apply(target, args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      return () => {
        (env.DB as any).prepare = originalPrepare;
      };
    }

    it('a D1 failure on one token does not block its siblings, the failing token is deferred, and the tick still reports ok', async () => {
      const [tokenA, tokenB, tokenC] = REGISTRY.slice(0, 3);
      const tokenIdByAddr = await seedBaselinesExcept(tokenA.address, tokenB.address, tokenC.address);
      const idA = tokenIdByAddr.get(tokenA.address)!;
      const idB = tokenIdByAddr.get(tokenB.address)!;
      const idC = tokenIdByAddr.get(tokenC.address)!;
      await seedCursor(ANCHOR_NUM, hash('cursor-isolation-noop'));

      // R1's sparse path is off, so seed a mature (n=50) 'mint' background per token first (recipient
      // CANDIDATE_ADDR, distinct from OUTSIDE_ADDR so it cannot inflate R5's per-recipient count). Token B's
      // is seeded too, though its candidate never reaches r1Evaluate (the injected D1 failure throws first).
      const unitByTokenId = new Map<number, bigint>();
      for (const [entry, id, tag] of [
        [tokenA, idA, 'a'],
        [tokenB, idB, 'b'],
        [tokenC, idC, 'c'],
      ] as const) {
        unitByTokenId.set(id, await seedR1MatureBackground(id, 'mint', ZERO_ADDR, CANDIDATE_ADDR, entry.decimals, 100_000, `iso-bg-${tag}`));
      }

      // One qualifying R1 mint per token, clearing the 33x-unit floor and z-score against that token's own
      // mature background.
      for (const [entry, id, tag] of [
        [tokenA, idA, 'a'],
        [tokenB, idB, 'b'],
        [tokenC, idC, 'c'],
      ] as const) {
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const log = rawLog({ address: entry.address, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: `tx-iso-${tag}`, logIndex: 0n, value: 40n * unitByTokenId.get(id)!, block: 4_999_990n });
        await writeChunk(env.DB, tokenByAddr, [log], 4_999_990n, 4_999_990n, hash(`iso-chunk-${tag}`));
      }

      const uninstall = installEventsQueryFailureFor(idB);
      try {
        const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
        const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

        expect(result.ok).toBe(true); // the tick itself never throws out — isolated, not aborted
        expect(result.note).toMatch(/1 token\(s\) failed detector processing/);

        // A and C: fully processed this same tick, despite B failing between them (REGISTRY order).
        expect(await anomalyCount(idA, 'R1')).toBe(1);
        expect(await anomalyCount(idC, 'R1')).toBe(1);
        expect(await anomalyCount(idB, 'R1')).toBe(0); // never reached runRules — its own try block threw first

        // B's ingest_dirty row is gone (the watermark advances unconditionally); its data lives on in
        // dirty_deferred rather than re-widening from the same stale point next tick.
        expect(await dirtyRowCount(idB)).toBe(0);
        expect(await deferredRow(idB)).toEqual({ from_block: 4_999_990, to_block: 4_999_990 });
        expect(await deferredRow(idA)).toBeNull();
        expect(await deferredRow(idC)).toBeNull();
      } finally {
        uninstall();
      }
    }, 60_000);

    it('when every selected token throws, the watermark still advances and ingest_dirty is still cleaned up', async () => {
      const [tokenA, tokenB] = REGISTRY.slice(0, 2);
      const tokenIdByAddr = await seedBaselinesExcept(tokenA.address, tokenB.address);
      const idA = tokenIdByAddr.get(tokenA.address)!;
      const idB = tokenIdByAddr.get(tokenB.address)!;
      await seedCursor(ANCHOR_NUM, hash('cursor-capture-noop'));

      for (const [entry, id, tag] of [
        [tokenA, idA, 'a'],
        [tokenB, idB, 'b'],
      ] as const) {
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const log = rawLog({ address: entry.address, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: `tx-cap-${tag}`, logIndex: 0n, value: 1n, block: 4_999_990n });
        await writeChunk(env.DB, tokenByAddr, [log], 4_999_990n, 4_999_990n, hash(`capture-chunk-${tag}`));
      }

      const watermarkBefore = await watermark('detectors');

      // Fail every token's events read this tick; the capture phase must commit regardless of the loop.
      const originalPrepare = env.DB.prepare.bind(env.DB);
      (env.DB as any).prepare = (sql: string) => {
        if (sql.includes('FROM events WHERE token_id')) throw new Error('simulated total D1 outage for events reads');
        return originalPrepare(sql);
      };
      try {
        const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
        const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

        expect(result.ok).toBe(true);
        expect(result.note).toMatch(/2 token\(s\) failed detector processing/);

        // The capture phase committed independently of the loop: the watermark passed both rows, both are
        // cleaned up from ingest_dirty, and their data lives in dirty_deferred for the next tick.
        expect(await watermark('detectors')).toBeGreaterThan(watermarkBefore ?? 0);
        expect(await dirtyRowCount(idA)).toBe(0);
        expect(await dirtyRowCount(idB)).toBe(0);
        expect(await deferredRow(idA)).toEqual({ from_block: 4_999_990, to_block: 4_999_990 });
        expect(await deferredRow(idB)).toEqual({ from_block: 4_999_990, to_block: 4_999_990 });
      } finally {
        (env.DB as any).prepare = originalPrepare;
      }
    }, 60_000);

    it('D1-expensive tokens trip DETECTOR_LOOP_MAX_D1_STATEMENTS: the loop stops cleanly, defers the remainder and reports it in the note', async () => {
      // DIRTY_TOKENS_PER_TICK (24) treasury-emission tokens, each with R3_MAX_EVENTS_PER_TICK (50) qualifying
      // "issue" events (from=treasury, above R3's floor, each to its own never-seen address). Saturated R3
      // costs ~50 extra D1 "prior sighting" queries per token on top of the ~5.8/token baseline, enough
      // across 24 tokens to cross DETECTOR_LOOP_MAX_D1_STATEMENTS=700 partway through.
      const treasuryTokens = REGISTRY.filter((e) => e.emission === 'treasury' && e.treasuries.length > 0).slice(0, DIRTY_TOKENS_PER_TICK);
      expect(treasuryTokens.length).toBe(DIRTY_TOKENS_PER_TICK); // the premise this test depends on

      // Baseline every registry token so takeSnapshots' needsBaseline bucket leaves these 24 alone (it would
      // make eth_call reads the anchor-only mock does not answer); only the dirty-queue selection drives them
      // into the detector loop.
      const tokenIdByAddr = await seedBaselinesExcept();
      await seedCursor(ANCHOR_NUM, hash('cursor-budget-trip-noop'));

      for (let t = 0; t < treasuryTokens.length; t++) {
        const entry = treasuryTokens[t];
        const id = tokenIdByAddr.get(entry.address)!;
        const treasury = entry.treasuries[0];
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const baseBlock = 4_000_000n + BigInt(t) * 1000n; // disjoint per-token ranges, purely for clarity
        const logs = Array.from({ length: 50 }, (_, i) => {
          const neverSeenAddr = `0x${(t * 1000 + i + 1).toString(16).padStart(40, '0')}`;
          return rawLog({
            address: entry.address,
            from: treasury,
            to: neverSeenAddr,
            tx: `tx-budget-${t}-${i}`,
            logIndex: 0n,
            value: 100n * 10n ** BigInt(entry.decimals), // comfortably above R3's floor
            block: baseBlock + BigInt(i),
          });
        });
        await writeChunk(env.DB, tokenByAddr, logs, baseBlock, baseBlock + 49n, hash(`budget-chunk-${t}`));
      }

      const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
      const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

      expect(result.ok).toBe(true); // a clean budget stop is not a tick failure
      expect(result.note).toMatch(/detector loop budget exhausted mid-tick/);

      const dirtyMatch = result.note.match(/detectors ran for (\d+) token/);
      const processedCount = dirtyMatch ? Number(dirtyMatch[1]) : -1;
      expect(processedCount).toBeGreaterThan(0); // at least some tokens got fully processed before the trip
      expect(processedCount).toBeLessThan(treasuryTokens.length); // but NOT all 24 — the trip genuinely interrupted it

      // Every token not reached is deferred (its data is not lost); the last in priority order (highest
      // minId) is the clearest check: it must still be waiting.
      const lastEntry = treasuryTokens[treasuryTokens.length - 1];
      const lastId = tokenIdByAddr.get(lastEntry.address)!;
      expect(await deferredRow(lastId)).not.toBeNull();
    }, 60_000);

    it('a death after the capture phase leaves every selected token\'s range in dirty_deferred', async () => {
      const N = 3; // below the cap: nothing loses the priority contest, so only the selection itself must be persisted
      const tokenIdByAddr = await seedBaselinesExcept();
      const testTokens = REGISTRY.slice(0, N);
      for (let i = 0; i < N; i++) {
        const entry = testTokens[i];
        const id = tokenIdByAddr.get(entry.address)!;
        const tokenByAddr: TokenByAddr = new Map([[entry.address, { id, treasuries: entry.treasuries }]]);
        const block = 4_999_990n + BigInt(i);
        const log = rawLog({ address: entry.address, from: ZERO_ADDR, to: OUTSIDE_ADDR, tx: `tx-death-${i}`, logIndex: 0n, value: 1n, block });
        await writeChunk(env.DB, tokenByAddr, [log], block, block, hash(`death-chunk-${i}`));
      }
      await seedCursor(ANCHOR_NUM, hash('cursor-death-noop'));

      // The pending-token query runs after the capture phase and before the loop; failing it stands in
      // for an isolate killed anywhere in the loop.
      const originalPrepare = env.DB.prepare.bind(env.DB);
      (env.DB as any).prepare = (sql: string) => {
        if (sql.includes('r0_pending_block IS NOT NULL AND r0_pending_block <=')) throw new Error('simulated death after capture');
        return originalPrepare(sql);
      };
      try {
        const clients: Clients = { pinned: buildAnchorOnlyPinnedClient(), logs: buildAnchorOnlyPinnedClient() };
        const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);
        expect(result.ok).toBe(false);
      } finally {
        (env.DB as any).prepare = originalPrepare;
      }

      expect(await watermark('detectors')).toBeGreaterThan(0);
      for (let i = 0; i < N; i++) {
        const block = Number(4_999_990n + BigInt(i));
        expect(await deferredRow(tokenIdByAddr.get(testTokens[i].address)!)).toEqual({ from_block: block, to_block: block });
      }
    }, 60_000);
  });
});
