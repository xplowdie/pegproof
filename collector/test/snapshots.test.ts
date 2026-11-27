import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, encodeFunctionData, parseAbi, padHex, toHex, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import {
  takeSnapshots,
  PINNED_READ_STAGGER_BATCHES,
  PINNED_READ_STAGGER_PAUSE_MS,
  HOURLY_STALE_MS,
  type SnapshotToken,
  type SleepFn,
} from '../src/snapshots.js';
import { MULTIPLIER_SELECTOR } from '../src/env.js';
import type { Anchors, AnchorPoint, Clients } from '../src/chain.js';

const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);

const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });

const TOKEN_A = '0x1111111111111111111111111111111111111111';
const TOKEN_B = '0x2222222222222222222222222222222222222222';
const TREASURY_1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function totalSupplyData() {
  return encodeFunctionData({ abi: erc20, functionName: 'totalSupply' });
}
function balanceOfData(addr: string) {
  return encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [addr as `0x${string}`] });
}
function callKey(to: string, data: string) {
  return `${to.toLowerCase()}|${data.toLowerCase()}`;
}

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}

type CallHandler = () => string;
type BlockHandler = (blockHex: string) => { hash: string } | never;

// retryCount: 0 mirrors production's pinned client (chain.ts PINNED_BATCH): viem's default client-level retry
// would fire un-batched requests and inflate the subrequest count, and here would retry a mocked failure up
// to 4x before this module sees it.
function mockPinned(callHandlers: Record<string, CallHandler>, blockHandler?: BlockHandler) {
  return createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: any) => {
          if (method === 'eth_call') {
            const { to, data } = params[0];
            const key = callKey(to, data);
            const handler = callHandlers[key];
            if (!handler) throw new Error(`unmocked eth_call ${key}`);
            return handler();
          }
          if (method === 'eth_getBlockByNumber') {
            if (!blockHandler) throw new Error(`unmocked eth_getBlockByNumber ${JSON.stringify(params)}`);
            return blockHandler(params[0]);
          }
          throw new Error(`unmocked method ${method}`);
        },
      },
      { retryCount: 0 }
    ),
  });
}

function clientsFor(pinnedCalls: Record<string, CallHandler>, blockHandler?: BlockHandler): Clients {
  const pinned = mockPinned(pinnedCalls, blockHandler);
  return { pinned, logs: pinned };
}

/** What resolveAnchors returns: the anchor is the finalized block. */
function anchorsAt(number: bigint): Anchors {
  const anchor: AnchorPoint = { number, hash: hash(`anchor${number}`) };
  return { anchor, finalized: anchor };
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
  await env.DB.exec('DELETE FROM balance_snapshots');
  await env.DB.exec('DELETE FROM integrity_incidents');
  await env.DB.exec('DELETE FROM token_history_proof');
  await env.DB.exec('DELETE FROM token_days');
  await env.DB.exec('DELETE FROM public_token_series');
  await env.DB.exec('DELETE FROM tokens');
}

async function seedToken(id: number, address: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, address, 'TEST', 18, 'unknown', '[]')
    .run();
}

async function seedSnapshot(
  tokenId: number,
  block: number,
  isBaseline: boolean,
  ts: string = SNAPSHOT_TS
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO balance_snapshots
       (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(tokenId, ts, block, hash(`old${block}`), null, '1', null, isBaseline ? 1 : 0, 0)
    .run();
  // This simulates a prior committed snapshot, so it must also carry the denormalized
  // `tokens.last_snapshot_ts`. MAX-preserving (only advances) so several seedSnapshot calls for one token, in
  // any order, leave the same latest ts that a real MAX(ts) read would.
  await env.DB
    .prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ? AND (last_snapshot_ts IS NULL OR ? > last_snapshot_ts)')
    .bind(ts, tokenId, ts)
    .run();
}

async function seedRebaselineIncident(tokenId: number, openedAt: string, resolved = 0): Promise<number> {
  await env.DB.prepare(
    `INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, 'rebaseline', ?, ?)`
  )
    .bind(tokenId, openedAt, 'gap from_block=1 to_block=2', resolved)
    .run();
  const row = (await env.DB.prepare(
    'SELECT id FROM integrity_incidents WHERE token_id = ? AND opened_at = ? ORDER BY id DESC LIMIT 1'
  )
    .bind(tokenId, openedAt)
    .first()) as any;
  return row.id as number;
}

async function seedCollectorErrorIncident(
  tokenId: number,
  openedAt: string,
  details: string,
  resolved = 0
): Promise<number> {
  await env.DB.prepare(
    `INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, 'collector_error', ?, ?)`
  )
    .bind(tokenId, openedAt, details, resolved)
    .run();
  const row = (await env.DB.prepare(
    'SELECT id FROM integrity_incidents WHERE token_id = ? AND opened_at = ? AND details = ? ORDER BY id DESC LIMIT 1'
  )
    .bind(tokenId, openedAt, details)
    .first()) as any;
  return row.id as number;
}

async function snapshotRows(tokenId?: number) {
  const q = tokenId
    ? env.DB.prepare('SELECT * FROM balance_snapshots WHERE token_id = ? ORDER BY id').bind(tokenId)
    : env.DB.prepare('SELECT * FROM balance_snapshots ORDER BY id');
  return ((await q.all()).results ?? []) as any[];
}

async function incidentRows(tokenId?: number) {
  const q = tokenId
    ? env.DB.prepare('SELECT * FROM integrity_incidents WHERE token_id = ? ORDER BY id').bind(tokenId)
    : env.DB.prepare('SELECT * FROM integrity_incidents ORDER BY id');
  return ((await q.all()).results ?? []) as any[];
}

// OFF_HOUR/ON_HOUR are two arbitrary distinct nowIso values: the due-gate is per-token snapshot age
// (HOURLY_STALE_MS), so neither minute has special meaning.
const OFF_HOUR = '2026-09-02T14:37:00.000Z';
const ON_HOUR = '2026-09-02T15:00:00.000Z';

const SNAPSHOT_TS = '2026-01-01T00:00:00.000Z'; // seedSnapshot's default ts
const REBASELINE_AFTER = '2026-01-02T00:00:00.000Z'; // newer than SNAPSHOT_TS — should force a rebaseline
const REBASELINE_BEFORE = '2025-12-31T00:00:00.000Z'; // older than SNAPSHOT_TS — already superseded, stale

/** `minutes` before `iso`, ISO-formatted, for snapshot ages relative to a test's nowIso
 * (HOURLY_STALE_MS=55min). */
function minutesBefore(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) - minutes * 60_000).toISOString();
}
/** `seconds` before `iso`, for exact-boundary tests the minute granularity cannot express. */
function secondsBefore(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) - seconds * 1000).toISOString();
}

describe('takeSnapshots', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('writes a baseline row (is_baseline=1) for a token with no prior snapshot, even off the hour boundary', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1000n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(500n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(1);
    expect(rows[0].is_baseline).toBe(1);
    expect(rows[0].total_supply).toBe('1000');
    expect(rows[0].block).toBe(500);
    expect(rows[0].block_hash).toBe(anchor.anchor.hash);
  });

  it('sets tokens.r0_pending_block to the snapshot block, and a newer snapshot overwrites it', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1000n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const pending = async () =>
      ((await env.DB.prepare('SELECT r0_pending_block AS p FROM tokens WHERE id = 1').first()) as { p: number | null }).p;

    expect(await pending()).toBeNull();
    await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), OFF_HOUR);
    expect(await pending()).toBe(500);

    const later = new Date(new Date(OFF_HOUR).getTime() + 56 * 60 * 1000).toISOString();
    await takeSnapshots(env.DB, clients, tokens, anchorsAt(560n), later);
    expect(await pending()).toBe(560);
  });

  it('a token snapshotted 50 minutes ago is not due (recent, under the 55-minute staleness threshold)', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, minutesBefore(OFF_HOUR, 50));

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('should not be called — token not due this tick');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(500n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(1); // only the pre-seeded row
  });

  it('a token whose last snapshot is 56 minutes old (past HOURLY_STALE_MS) gets a fresh non-baseline row', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, minutesBefore(ON_HOUR, 56));

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(2000n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(500n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(2);
    expect(rows[1].is_baseline).toBe(0);
    expect(rows[1].total_supply).toBe('2000');
  });

  it('a token whose last snapshot is 50 minutes old is not due (boundary: under the threshold)', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, minutesBefore(ON_HOUR, 50));

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('should not be called — token not due this tick');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(500n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR);
    expect(result).toEqual({ written: 0, errors: 0 });
    expect((await snapshotRows(1)).length).toBe(1); // only the pre-seeded row
  });

  it('boundary: a snapshot exactly HOURLY_STALE_MS (55 min) old is not yet due (">", not ">=")', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, new Date(Date.parse(ON_HOUR) - HOURLY_STALE_MS).toISOString());

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('should not be called — token not due this tick');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), ON_HOUR);
    expect(result).toEqual({ written: 0, errors: 0 });
  });

  it('boundary: a snapshot one second past HOURLY_STALE_MS old is due', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, secondsBefore(ON_HOUR, HOURLY_STALE_MS / 1000 + 1));

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), ON_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });
  });

  it('treasury_balance is NULL when the token has no known treasuries', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows[0].treasury_balance).toBeNull();
  });

  describe('price annotation', () => {
    const priceAbi = parseAbi([
      'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
      'function oraclePaused() view returns (bool)',
    ]);
    const FEED = '0xfeedfeedfeedfeedfeedfeedfeedfeedfeedfeed';
    const roundData = () => encodeFunctionData({ abi: priceAbi, functionName: 'latestRoundData' });
    const pausedData = () => encodeFunctionData({ abi: priceAbi, functionName: 'oraclePaused' });
    const round = (answer: bigint, updatedAt: bigint) =>
      ('0x' + [1n, answer, 0n, updatedAt, 1n].map((v) => u256(v).slice(2)).join('')) as `0x${string}`;
    const priceColumns = async () =>
      (
        await env.DB.prepare(
          'SELECT total_supply, price_answer, price_decimals, price_updated_at, price_paused FROM balance_snapshots'
        ).all()
      ).results as any[];
    const priced: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [], priceFeed: { feed: FEED, decimals: 8 } }];
    const supplyCalls = {
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    };

    it('writes supply and NULL price columns when the price read failed', async () => {
      await seedToken(1, TOKEN_A);
      const clients = clientsFor({
        ...supplyCalls,
        [callKey(FEED, roundData())]: () => {
          throw new Error('execution reverted');
        },
        [callKey(TOKEN_A, pausedData())]: () => u256(0n),
      });
      const result = await takeSnapshots(env.DB, clients, priced, anchorsAt(1n), OFF_HOUR);
      expect(result).toEqual({ written: 1, errors: 0 });
      const rows = await priceColumns();
      expect(rows.length).toBe(1);
      expect(rows[0]).toEqual({
        total_supply: '1',
        price_answer: null,
        price_decimals: null,
        price_updated_at: null,
        price_paused: null,
      });
      const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM integrity_incidents').first() as { n: number } | null;
      expect(count!.n).toBe(0);
    });

    it('writes the price columns when the price read succeeded', async () => {
      await seedToken(1, TOKEN_A);
      const clients = clientsFor({
        ...supplyCalls,
        [callKey(FEED, roundData())]: () => round(23_791_728_091n, 1_791_206_126n),
        [callKey(TOKEN_A, pausedData())]: () => u256(0n),
      });
      const result = await takeSnapshots(env.DB, clients, priced, anchorsAt(1n), OFF_HOUR);
      expect(result).toEqual({ written: 1, errors: 0 });
      const rows = await priceColumns();
      expect(rows[0]).toEqual({
        total_supply: '1',
        price_answer: '23791728091',
        price_decimals: 8,
        price_updated_at: 1791206126,
        price_paused: 0,
      });
    });
  });

  it('ui_multiplier is NULL on a genuine on-chain revert (legitimate — token has no multiplier)', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted: unknown selector');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows[0].ui_multiplier).toBeNull();
    const incidents = await incidentRows(1);
    expect(incidents.length).toBe(0);
  });

  it('a totalSupply read Error creates a collector_error incident and skips the row (never a fabricated row)', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('CallExecutionError: boom-totalsupply-9f3a');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(0);
    const incidents = await incidentRows(1);
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('collector_error');
    expect(incidents[0].details).toMatch(/boom-totalsupply-9f3a/);
  });

  const NODE_BEHIND = 'Missing or invalid parameters.\nDouble check you have provided the correct parameters.\n\nDetails: header not found';
  const nodeBehindClients = () =>
    clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error(NODE_BEHIND);
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
  const minutesBefore = (iso: string, m: number) => new Date(Date.parse(iso) - m * 60_000).toISOString();

  it('a node behind the anchor block ("header not found") skips a recently read token without an incident, so it is read again next tick', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 1, true, minutesBefore(OFF_HOUR, 60));
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, nodeBehindClients(), tokens, anchorsAt(2n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });
    expect((await incidentRows(1)).length).toBe(0);
  }, 10_000);

  it('the same failure on a token not read for over two hours opens a collector_error, so a node that never catches up is never silent', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 1, true, minutesBefore(OFF_HOUR, 121));
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    await takeSnapshots(env.DB, nodeBehindClients(), tokens, anchorsAt(2n), OFF_HOUR);
    const incidents = await incidentRows(1);
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('collector_error');
  }, 10_000);

  it('and on a token never read, it opens a collector_error as any failure does', async () => {
    await seedToken(1, TOKEN_A);
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    await takeSnapshots(env.DB, nodeBehindClients(), tokens, anchorsAt(2n), OFF_HOUR);
    expect((await incidentRows(1)).length).toBe(1);
  }, 10_000);

  it('a treasuryBalance read Error creates an incident and skips the row', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(7n),
      [callKey(TOKEN_A, balanceOfData(TREASURY_1))]: () => {
        throw new Error('CallExecutionError: boom-treasury-b2c1');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [TREASURY_1] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(0);
    const incidents = await incidentRows(1);
    expect(incidents.length).toBe(1);
    expect(incidents[0].details).toMatch(/boom-treasury-b2c1/);
  });

  it('a uiMultiplier read Error (transient failure, not a revert) creates an incident and skips the row', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(7n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('HttpRequestError: 429 Too Many Requests');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(0);
    const incidents = await incidentRows(1);
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('collector_error');
    expect(incidents[0].details).toMatch(/429/);
    // Extended timeout: the "429 Too Many Requests" mock also exercises chain.ts's 429-pacing retry pass,
    // which adds a real ~1s delay; the incident is still recorded from the final error.
  }, 60_000);

  it('one token erroring does not block a sibling token snapshot in the same tick', async () => {
    await seedToken(1, TOKEN_A);
    await seedToken(2, TOKEN_B);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('boom-a');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
      [callKey(TOKEN_B, totalSupplyData())]: () => u256(42n),
      [callKey(TOKEN_B, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [
      { id: 1, address: TOKEN_A, treasuries: [] },
      { id: 2, address: TOKEN_B, treasuries: [] },
    ];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 1 });

    expect((await snapshotRows(1)).length).toBe(0);
    expect((await snapshotRows(2)).length).toBe(1);
    expect((await incidentRows(1)).length).toBe(1);
    expect((await incidentRows(2)).length).toBe(0);
  });

  it('when the anchor is the finalized block, the row is written finalized=1', async () => {
    await seedToken(1, TOKEN_A);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(900n);

    await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR);
    const rows = await snapshotRows(1);
    expect(rows[0].finalized).toBe(1);
  });

  it('no tokens due this tick makes no pinned RPC calls', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, minutesBefore(OFF_HOUR, 10)); // recent — not stale
    const clients = clientsFor({}); // any eth_call throws 'unmocked'
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 0 });
  });
});

describe('takeSnapshots — rebaseline coordination', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('an unresolved rebaseline incident newer than the latest snapshot forces a fresh baseline row and resolves the incident', async () => {
    await seedToken(1, TOKEN_A);
    // Recent (10 min old), so not stale on its own (55-min threshold): this isolates the rebaseline forcing.
    await seedSnapshot(1, 400, true, minutesBefore(OFF_HOUR, 10));
    const incidentId = await seedRebaselineIncident(1, minutesBefore(OFF_HOUR, 5)); // newer than the snapshot

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(9000n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(700n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(2);
    expect(rows[1].is_baseline).toBe(1);
    expect(rows[1].total_supply).toBe('9000');

    const incidents = await incidentRows(1);
    const rebaselineIncident = incidents.find((i: any) => i.id === incidentId);
    expect(rebaselineIncident.resolved).toBe(1);
  });

  it('boundary: a rebaseline incident opened at the same instant as the latest snapshot still forces a fresh baseline', async () => {
    await seedToken(1, TOKEN_A);
    // Same-tick scenario: the token got a regular snapshot earlier in a tick whose nowIso is SAME_TICK, then
    // gaps.ts's rebaseline() opened the incident later in that tick with the identical nowIso, so opened_at
    // === latestTs exactly. With `>` instead of `>=` the token was never re-baselined and R0 would reconcile
    // straight across the gap.
    const SAME_TICK = minutesBefore(OFF_HOUR, 10);
    await seedSnapshot(1, 400, true, SAME_TICK);
    const incidentId = await seedRebaselineIncident(1, SAME_TICK);

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(9000n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(700n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows.length).toBe(2);
    expect(rows[1].is_baseline).toBe(1);
    expect(rows[1].total_supply).toBe('9000');

    const incidents = await incidentRows(1);
    const rebaselineIncident = incidents.find((i: any) => i.id === incidentId);
    expect(rebaselineIncident.resolved).toBe(1);
  });

  it('an unresolved rebaseline incident older than the latest snapshot does not force a baseline (already superseded) and stays unresolved', async () => {
    await seedToken(1, TOKEN_A);
    // Recent (10 min old), under HOURLY_STALE_MS, so a spurious "due via staleness" cannot mask what this
    // tests.
    await seedSnapshot(1, 400, true, minutesBefore(OFF_HOUR, 10));
    const incidentId = await seedRebaselineIncident(1, minutesBefore(OFF_HOUR, 20)); // older than the snapshot

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('should not be called — token not due this tick');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const anchor = anchorsAt(700n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 0 });

    expect((await snapshotRows(1)).length).toBe(1); // only the pre-seeded row
    const incidents = await incidentRows(1);
    const rebaselineIncident = incidents.find((i: any) => i.id === incidentId);
    expect(rebaselineIncident.resolved).toBe(0);
  });

  it('multiple unresolved rebaseline incidents for the same token all resolve when the forced baseline row is written', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, minutesBefore(OFF_HOUR, 10)); // recent, not otherwise stale
    const id1 = await seedRebaselineIncident(1, minutesBefore(OFF_HOUR, 5));
    const id2 = await seedRebaselineIncident(1, minutesBefore(OFF_HOUR, 3));

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(700n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const incidents = await incidentRows(1);
    expect(incidents.find((i: any) => i.id === id1).resolved).toBe(1);
    expect(incidents.find((i: any) => i.id === id2).resolved).toBe(1);
  });

  it('a read error on a forced-rebaseline token skips the row and leaves the rebaseline incident unresolved (never a fabricated baseline)', async () => {
    await seedToken(1, TOKEN_A);
    await seedSnapshot(1, 400, true, minutesBefore(OFF_HOUR, 10)); // recent, not otherwise stale
    const incidentId = await seedRebaselineIncident(1, minutesBefore(OFF_HOUR, 5));

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('CallExecutionError: boom-rebaseline-read');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(700n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });

    expect((await snapshotRows(1)).length).toBe(1); // only the pre-seeded row
    const incidents = await incidentRows(1);
    const rebaselineIncident = incidents.find((i: any) => i.id === incidentId);
    expect(rebaselineIncident.resolved).toBe(0);
  });

  it('a brand-new token (no prior snapshot) with a redundant unresolved rebaseline incident still resolves it on its first baseline', async () => {
    await seedToken(1, TOKEN_A);
    const incidentId = await seedRebaselineIncident(1, REBASELINE_AFTER);

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(700n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const rows = await snapshotRows(1);
    expect(rows[0].is_baseline).toBe(1);
    const incidents = await incidentRows(1);
    expect(incidents.find((i: any) => i.id === incidentId).resolved).toBe(1);
  });
});

describe('takeSnapshots — collector_error auto-resolve (transient incidents)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a successful write auto-resolves an open transient collector_error incident', async () => {
    await seedToken(1, TOKEN_A);
    const transientId = await seedCollectorErrorIncident(1, SNAPSHOT_TS, 'RPC Request failed with status 503');

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const incidents = await incidentRows(1);
    expect(incidents.find((i: any) => i.id === transientId).resolved).toBe(1);
  });

  it('a failed read leaves an existing unresolved collector_error incident untouched and opens no second one', async () => {
    await seedToken(1, TOKEN_A);
    const oldId = await seedCollectorErrorIncident(1, SNAPSHOT_TS, 'RPC Request failed with status 503');

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('CallExecutionError: boom-still-failing');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    // `errors` still counts this attempt although no new incident row is written (see hasOpenCollectorError).
    expect(result).toEqual({ written: 0, errors: 1 });

    const incidents = await incidentRows(1);
    expect(incidents).toHaveLength(1); // no second incident opened — the whole point of the R1 fix
    expect(incidents[0].id).toBe(oldId);
    expect(incidents[0].resolved).toBe(0); // untouched — read failed, nothing resolves
    expect(incidents[0].details).toBe('RPC Request failed with status 503'); // original details preserved, not overwritten
  });

  it('a failed read on a token with no unresolved collector_error incident still opens one', async () => {
    await seedToken(1, TOKEN_A);

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('CallExecutionError: boom-first-time');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });

    const incidents = await incidentRows(1);
    expect(incidents).toHaveLength(1);
    expect(incidents[0].resolved).toBe(0);
    expect(incidents[0].details).toMatch(/boom-first-time/);
  });

  it('a resolved prior collector_error incident does not suppress a new one; only an unresolved one gates', async () => {
    await seedToken(1, TOKEN_A);
    const oldId = await seedCollectorErrorIncident(1, SNAPSHOT_TS, 'RPC Request failed with status 503', 1); // resolved=1

    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('CallExecutionError: boom-again-after-resolved');
      },
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(1n), OFF_HOUR);
    expect(result).toEqual({ written: 0, errors: 1 });

    const incidents = await incidentRows(1);
    expect(incidents).toHaveLength(2); // the old (resolved) one, plus a genuinely new one
    const newIncident = incidents.find((i: any) => i.id !== oldId);
    expect(newIncident).toBeDefined();
    expect(newIncident.resolved).toBe(0);
    expect(newIncident.details).toMatch(/boom-again-after-resolved/);
  });
});

/**
 * `bootstrapCap` caps how many "needs baseline" tokens one `takeSnapshots` call reads, off-hour only. Generic
 * N-token setup (not TOKEN_A/TOKEN_B) so the "first N, then the next N" sliding window is really exercised.
 */
describe('takeSnapshots — bootstrapCap', () => {
  function tokenAddr(i: number): string {
    return `0x${i.toString(16).padStart(2, '0')}${'0'.repeat(38)}`;
  }

  function manyTokens(n: number): SnapshotToken[] {
    return Array.from({ length: n }, (_, i) => ({ id: i + 1, address: tokenAddr(i + 1), treasuries: [] }));
  }

  function genericClients(n: number): Clients {
    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= n; i++) {
      const addr = tokenAddr(i);
      calls[callKey(addr, totalSupplyData())] = () => u256(BigInt(1000 + i));
      calls[callKey(addr, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    return clientsFor(calls);
  }

  beforeEach(async () => {
    await resetDb();
  });

  it('off-hour: caps the needs-baseline pass to bootstrapCap tokens; a second call picks up the next batch (sliding window)', async () => {
    const N = 5;
    const CAP = 2;
    for (let i = 1; i <= N; i++) await seedToken(i, tokenAddr(i));
    const tokens = manyTokens(N);
    const clients = genericClients(N);
    // Anchor divisible by every due.length here (5, then 3, then 1), so the starvation-guard rotation
    // (offset = anchor.number % due.length) stays at offset=0; rotation has its own test below.
    const anchor = anchorsAt(15n);

    const first = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR, CAP);
    expect(first).toEqual({ written: CAP, errors: 0 });

    let baselined = (await env.DB.prepare('SELECT token_id FROM balance_snapshots ORDER BY token_id').all()).results as any[];
    expect(baselined.map((r) => r.token_id)).toEqual([1, 2]); // array order, first CAP entries

    // Second call, same tick shape (the next D1_IN_CLAUSE_BATCH chunk or next tick): tokens 1-2 now have a
    // baseline, so needsBaseline advances to 3-4.
    const second = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR, CAP);
    expect(second).toEqual({ written: CAP, errors: 0 });

    baselined = (await env.DB.prepare('SELECT token_id FROM balance_snapshots ORDER BY token_id').all()).results as any[];
    expect(baselined.map((r) => r.token_id)).toEqual([1, 2, 3, 4]);

    // Third call finishes the last one (N=5, 2+2+1).
    const third = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR, CAP);
    expect(third).toEqual({ written: 1, errors: 0 });
    baselined = (await env.DB.prepare('SELECT token_id FROM balance_snapshots ORDER BY token_id').all()).results as any[];
    expect(baselined.map((r) => r.token_id)).toEqual([1, 2, 3, 4, 5]);

    // Nothing left to baseline — a fourth call is a clean no-op.
    const fourth = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR, CAP);
    expect(fourth).toEqual({ written: 0, errors: 0 });
  });

  it('starvation guard: a persistently-erroring prefix cannot block tokens behind it; a later tick rotates past them', async () => {
    const N = 50;
    const FAIL_COUNT = 40; // tokens 1..40 always error; 41..50 always succeed
    const CAP = 40;
    for (let i = 1; i <= N; i++) await seedToken(i, tokenAddr(i));
    const tokens = manyTokens(N);

    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= N; i++) {
      const addr = tokenAddr(i);
      calls[callKey(addr, totalSupplyData())] =
        i <= FAIL_COUNT
          ? () => {
              throw new Error('CallExecutionError: persistent-failure');
            }
          : () => u256(BigInt(1000 + i));
      calls[callKey(addr, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    const clients = clientsFor(calls);

    // Tick 1: offset = 500 % 50 = 0 -> window = due[0..40) = tokens 1-40, ALL erroring.
    const first = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), OFF_HOUR, CAP);
    expect(first).toEqual({ written: 0, errors: FAIL_COUNT });
    expect((await snapshotRows()).length).toBe(0); // nothing written yet — every attempt errored

    // Without the guard (naive due.slice(0, CAP)), tick 2 would select the same first 40, still all erroring,
    // and tokens 41-50 would never be attempted. With it, offset = 540 % 50 = 40 gives window due[40..50)
    // then due[0..30) = tokens 41-50 (never tried) + tokens 1-30 (still erroring).
    const second = await takeSnapshots(env.DB, clients, tokens, anchorsAt(540n), OFF_HOUR, CAP);
    expect(second).toEqual({ written: 10, errors: 30 });

    const baselinedIds = (await snapshotRows()).map((r: any) => r.token_id).sort((a: number, b: number) => a - b);
    // Tokens 41-50 escaped starvation and got a baseline: with the naive design this set would stay empty.
    expect(baselinedIds).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);

    // Tokens 1-40 (tick 1's window) and 1-30 (tick 2's wrapped tail) all have a collector_error incident:
    // attempted and failed, not starved.
    const incidentTokenIds = new Set((await incidentRows()).map((r: any) => r.token_id));
    for (let i = 1; i <= 40; i++) expect(incidentTokenIds.has(i)).toBe(true);
  }, 60_000);

  it('the stale-refresh bucket is not sliced by bootstrapCap, which only caps the needsBaseline bucket', async () => {
    const N = 6;
    const CAP = 2;
    for (let i = 1; i <= N; i++) {
      await seedToken(i, tokenAddr(i));
      await seedSnapshot(i, 400, true, SNAPSHOT_TS); // every token already has a baseline, and it's WAY stale (Jan vs Sept) — the stale-refresh bucket, not needsBaseline
    }
    const tokens = manyTokens(N);
    const clients = genericClients(N);
    const anchor = anchorsAt(500n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR, CAP); // no staleRefreshCap passed
    expect(result).toEqual({ written: N, errors: 0 }); // all 6, not capped to 2 — bootstrapCap only ever caps the needsBaseline bucket

    const rows = (await env.DB.prepare('SELECT token_id, is_baseline FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(ON_HOUR).all()).results as any[];
    expect(rows.length).toBe(N);
    expect(rows.every((r) => r.is_baseline === 0)).toBe(true); // fresh, non-baseline rows — stale-refresh, not bootstrap
  });

  it('bootstrapCap omitted (undefined) preserves the prior unsliced off-hour behavior', async () => {
    const N = 4;
    for (let i = 1; i <= N; i++) await seedToken(i, tokenAddr(i));
    const tokens = manyTokens(N);
    const clients = genericClients(N);
    const anchor = anchorsAt(500n);

    const result = await takeSnapshots(env.DB, clients, tokens, anchor, OFF_HOUR); // no cap argument
    expect(result).toEqual({ written: N, errors: 0 });
  });
});

/**
 * The stale-refresh bucket is not sliced by bootstrapCap (see the "NOT sliced by bootstrapCap" test
 * above), but every token it snapshots feeds index.ts's detector loop via `activeTokenIds`, defeating
 * DIRTY_TOKENS_PER_TICK when a long gap makes every token stale at once. `staleRefreshCap` closes that
 * with the same `capWithRotation` mechanism (rotation + starvation guard) as bootstrapCap; these tests
 * mirror that describe's shapes.
 */
describe('takeSnapshots — staleRefreshCap', () => {
  function tokenAddr(i: number): string {
    return `0x${i.toString(16).padStart(2, '0')}${'7'.repeat(38)}`;
  }
  function manyTokens(n: number): SnapshotToken[] {
    return Array.from({ length: n }, (_, i) => ({ id: i + 1, address: tokenAddr(i + 1), treasuries: [] }));
  }
  function genericClients(n: number): Clients {
    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= n; i++) {
      const addr = tokenAddr(i);
      calls[callKey(addr, totalSupplyData())] = () => u256(BigInt(1000 + i));
      calls[callKey(addr, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    return clientsFor(calls);
  }
  const noSleep: SleepFn = async () => {}; // keeps these tests fast — pacing itself is covered by the dedicated staggering describe block above

  beforeEach(async () => {
    await resetDb();
  });

  it('off-hour: caps the stale-refresh pass to staleRefreshCap tokens with the bootstrapCap rotation; a second call takes the next batch', async () => {
    const N = 5;
    const CAP = 2;
    for (let i = 1; i <= N; i++) {
      await seedToken(i, tokenAddr(i));
      await seedSnapshot(i, 400, true, SNAPSHOT_TS); // already baselined and WAY stale -> stale-refresh bucket, not needsBaseline
    }
    const tokens = manyTokens(N);
    const clients = genericClients(N);
    // Anchor divisible by every due.length here (5, then 3, then 1), so the rotation offset is 0 throughout.
    const anchor = anchorsAt(15n);

    const first = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR, undefined, noSleep, CAP);
    expect(first).toEqual({ written: CAP, errors: 0 });
    let rows = (await env.DB.prepare('SELECT token_id FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(ON_HOUR).all()).results as any[];
    expect(rows.map((r) => r.token_id)).toEqual([1, 2]);

    // Second call: tokens 1-2 now have a fresh (ON_HOUR) snapshot and are no longer stale, so the bucket
    // advances to 3-4.
    const second = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR, undefined, noSleep, CAP);
    expect(second).toEqual({ written: CAP, errors: 0 });
    rows = (await env.DB.prepare('SELECT token_id FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(ON_HOUR).all()).results as any[];
    expect(rows.map((r) => r.token_id)).toEqual([1, 2, 3, 4]);

    const third = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR, undefined, noSleep, CAP);
    expect(third).toEqual({ written: 1, errors: 0 });

    const fourth = await takeSnapshots(env.DB, clients, tokens, anchor, ON_HOUR, undefined, noSleep, CAP);
    expect(fourth).toEqual({ written: 0, errors: 0 }); // every token now has a fresh ON_HOUR snapshot — nothing left stale
  });

  it('starvation guard applies to the stale-refresh bucket too: a persistently-erroring prefix cannot block tokens behind it forever', async () => {
    const N = 50;
    const FAIL_COUNT = 40;
    const CAP = 40;
    for (let i = 1; i <= N; i++) {
      await seedToken(i, tokenAddr(i));
      await seedSnapshot(i, 400, true, SNAPSHOT_TS);
    }
    const tokens = manyTokens(N);

    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= N; i++) {
      const addr = tokenAddr(i);
      calls[callKey(addr, totalSupplyData())] =
        i <= FAIL_COUNT
          ? () => {
              throw new Error('CallExecutionError: persistent-failure');
            }
          : () => u256(BigInt(1000 + i));
      calls[callKey(addr, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    const clients = clientsFor(calls);

    const first = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), ON_HOUR, undefined, noSleep, CAP);
    expect(first).toEqual({ written: 0, errors: FAIL_COUNT });

    // A different anchor rotates the window past the erroring prefix, as in bootstrapCap's starvation test.
    const second = await takeSnapshots(env.DB, clients, tokens, anchorsAt(540n), ON_HOUR, undefined, noSleep, CAP);
    expect(second).toEqual({ written: 10, errors: 30 });

    const baselinedIds = (await snapshotRows()).filter((r: any) => r.ts === ON_HOUR).map((r: any) => r.token_id).sort((a: number, b: number) => a - b);
    expect(baselinedIds).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
  }, 60_000);

  it('staleRefreshCap omitted (undefined) preserves the prior unsliced behavior', async () => {
    const N = 4;
    for (let i = 1; i <= N; i++) {
      await seedToken(i, tokenAddr(i));
      await seedSnapshot(i, 400, true, SNAPSHOT_TS);
    }
    const tokens = manyTokens(N);
    const clients = genericClients(N);

    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), ON_HOUR); // no staleRefreshCap
    expect(result).toEqual({ written: N, errors: 0 });
  });

  it('staleRefreshCap and bootstrapCap apply independently in one call: each bucket gets its own cap and rotation', async () => {
    // Token 1: brand new (needsBaseline). Token 2: already baselined, way stale (stale-refresh).
    await seedToken(1, tokenAddr(1));
    await seedToken(2, tokenAddr(2));
    await seedSnapshot(2, 400, true, SNAPSHOT_TS);
    const tokens = manyTokens(2);
    const clients = genericClients(2);

    const result = await takeSnapshots(env.DB, clients, tokens, anchorsAt(500n), ON_HOUR, 1, noSleep, 1);
    expect(result).toEqual({ written: 2, errors: 0 }); // both buckets have exactly 1 member <= their own cap -> neither is actually sliced

    const rows = (await env.DB.prepare('SELECT token_id, is_baseline FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(ON_HOUR).all()).results as any[];
    expect(rows.map((r: any) => [r.token_id, r.is_baseline])).toEqual([[1, 1], [2, 0]]); // token 1 baselined, token 2 refreshed
  });
});

/**
 * Alchemy CU/s errors on pinned reads rose 27->51/generation once many tokens had a second treasury_addresses
 * entry (see snapshots.ts's PINNED_READ_STAGGER_BATCHES). These tests drive `takeSnapshots` with a spy
 * `sleepFn` (7th param) to assert the wave/pause mechanics without real waits.
 */
describe('takeSnapshots — pinned-read staggering', () => {
  function stagerAddr(i: number): string {
    return `0x${i.toString(16).padStart(2, '0')}${'1'.repeat(38)}`;
  }
  function stagerTokens(n: number): SnapshotToken[] {
    return Array.from({ length: n }, (_, i) => ({ id: i + 1, address: stagerAddr(i + 1), treasuries: [] }));
  }
  function stagerClients(n: number): Clients {
    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= n; i++) {
      const addr = stagerAddr(i);
      calls[callKey(addr, totalSupplyData())] = () => u256(BigInt(2000 + i));
      calls[callKey(addr, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    return clientsFor(calls);
  }
  function sleepSpy(): { fn: SleepFn; calls: number[] } {
    const calls: number[] = [];
    return { fn: async (ms: number) => { calls.push(ms); }, calls };
  }

  beforeEach(async () => {
    await resetDb();
  });

  it('PINNED_READ_STAGGER_BATCHES*2 due tokens split into BATCHES equal waves with a PAUSE_MS pause between waves (N-1 for N)', async () => {
    const N = PINNED_READ_STAGGER_BATCHES * 2; // 8 — evenly divisible, one clean case
    for (let i = 1; i <= N; i++) await seedToken(i, stagerAddr(i));
    const { fn, calls } = sleepSpy();

    const result = await takeSnapshots(env.DB, stagerClients(N), stagerTokens(N), anchorsAt(500n), OFF_HOUR, undefined, fn);
    expect(result).toEqual({ written: N, errors: 0 });

    // PINNED_READ_STAGGER_BATCHES waves -> BATCHES-1 pauses, never before the first wave.
    expect(calls).toEqual(Array(PINNED_READ_STAGGER_BATCHES - 1).fill(PINNED_READ_STAGGER_PAUSE_MS));

    // Every token still gets its row: staggering must not drop a wave's results.
    const rows = (await env.DB.prepare('SELECT token_id, total_supply FROM balance_snapshots ORDER BY token_id').all()).results as any[];
    expect(rows.length).toBe(N);
    for (let i = 1; i <= N; i++) expect(rows[i - 1].total_supply).toBe(String(2000 + i));
  });

  it('a due list smaller than PINNED_READ_STAGGER_BATCHES uses one wave per token — fewer pauses, never an empty wave', async () => {
    const N = 2; // < PINNED_READ_STAGGER_BATCHES (4)
    for (let i = 1; i <= N; i++) await seedToken(i, stagerAddr(i));
    const { fn, calls } = sleepSpy();

    const result = await takeSnapshots(env.DB, stagerClients(N), stagerTokens(N), anchorsAt(500n), OFF_HOUR, undefined, fn);
    expect(result).toEqual({ written: N, errors: 0 });
    expect(calls).toEqual([PINNED_READ_STAGGER_PAUSE_MS]); // 2 waves (1 token each) -> exactly 1 pause
  });

  it('a single due token makes exactly one wave — zero pauses', async () => {
    await seedToken(1, stagerAddr(1));
    const { fn, calls } = sleepSpy();

    const result = await takeSnapshots(env.DB, stagerClients(1), stagerTokens(1), anchorsAt(500n), OFF_HOUR, undefined, fn);
    expect(result).toEqual({ written: 1, errors: 0 });
    expect(calls).toEqual([]);
  });

  it('a due list not evenly divisible by PINNED_READ_STAGGER_BATCHES still covers every token across its waves exactly once', async () => {
    const N = PINNED_READ_STAGGER_BATCHES * 2 + 1; // 9 — one wave ends up smaller
    for (let i = 1; i <= N; i++) await seedToken(i, stagerAddr(i));
    const { fn, calls } = sleepSpy();

    const result = await takeSnapshots(env.DB, stagerClients(N), stagerTokens(N), anchorsAt(500n), OFF_HOUR, undefined, fn);
    expect(result).toEqual({ written: N, errors: 0 });
    expect(calls.length).toBe(PINNED_READ_STAGGER_BATCHES - 1);

    const tokenIds = (await env.DB.prepare('SELECT token_id FROM balance_snapshots ORDER BY token_id').all()).results as any[];
    expect(tokenIds.map((r) => r.token_id)).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  });

  it('staggering interacts correctly with bootstrapCap: the capped subset still goes through waves/pauses, not one burst', async () => {
    const N = 10;
    const CAP = 6; // > PINNED_READ_STAGGER_BATCHES, so the capped subset itself still splits into waves
    for (let i = 1; i <= N; i++) await seedToken(i, stagerAddr(i));
    const { fn, calls } = sleepSpy();

    const result = await takeSnapshots(env.DB, stagerClients(N), stagerTokens(N), anchorsAt(500n), OFF_HOUR, CAP, fn);
    expect(result).toEqual({ written: CAP, errors: 0 }); // bootstrapCap still caps total work this call
    expect(calls.length).toBe(PINNED_READ_STAGGER_BATCHES - 1); // the CAPPED subset (6 tokens) still staggers over 4 waves
  });

  it('a failing wave does not prevent a later wave from running (errors and successes both merge into the final result)', async () => {
    const N = PINNED_READ_STAGGER_BATCHES * 2; // 8 — 2 tokens per wave
    for (let i = 1; i <= N; i++) await seedToken(i, stagerAddr(i));
    // Token 1 (first wave) always fails; every other token succeeds.
    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= N; i++) {
      const addr = stagerAddr(i);
      calls[callKey(addr, totalSupplyData())] =
        i === 1
          ? () => {
              throw new Error('CallExecutionError: boom-wave-1');
            }
          : () => u256(BigInt(3000 + i));
      calls[callKey(addr, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    const { fn, calls: sleepCalls } = sleepSpy();

    const result = await takeSnapshots(env.DB, clientsFor(calls), stagerTokens(N), anchorsAt(500n), OFF_HOUR, undefined, fn);
    expect(result).toEqual({ written: N - 1, errors: 1 });
    expect(sleepCalls.length).toBe(PINNED_READ_STAGGER_BATCHES - 1); // all waves still ran despite the first wave's error
  });
});

/**
 * A long cron gap (GH Actions has no runs 20:00-05:00 UTC; CF's cron trigger is also erratic) can push every
 * baselined token past HOURLY_STALE_MS at once. That must still go through pinned-read staggering (multiple
 * paused waves), not one burst, however large the stale-refresh bucket gets.
 */
describe('takeSnapshots — all tokens stale after a long pause still staggers', () => {
  function longPauseAddr(i: number): string {
    return `0x${i.toString(16).padStart(2, '0')}${'4'.repeat(38)}`;
  }
  function sleepSpy(): { fn: SleepFn; calls: number[] } {
    const calls: number[] = [];
    return { fn: async (ms: number) => { calls.push(ms); }, calls };
  }

  beforeEach(async () => {
    await resetDb();
  });

  it('every token going stale at once (simulating a long cron gap) is staggered across waves, not one burst', async () => {
    const N = 10; // > PINNED_READ_STAGGER_BATCHES, so the burst is meaningfully large
    const calls: Record<string, CallHandler> = {};
    for (let i = 1; i <= N; i++) {
      const address = longPauseAddr(i);
      await seedToken(i, address);
      // A cron gap of several hours: every token's last snapshot is equally stale.
      await seedSnapshot(i, 400, true, minutesBefore(ON_HOUR, 180));
      calls[callKey(address, totalSupplyData())] = () => u256(BigInt(4000 + i));
      calls[callKey(address, MULTIPLIER_SELECTOR)] = () => {
        throw new Error('execution reverted');
      };
    }
    const tokens: SnapshotToken[] = Array.from({ length: N }, (_, i) => ({ id: i + 1, address: longPauseAddr(i + 1), treasuries: [] }));
    const { fn, calls: sleepCalls } = sleepSpy();

    // No bootstrapCap: this is the stale-refresh bucket, which is never capped, but must still stagger.
    const result = await takeSnapshots(env.DB, clientsFor(calls), tokens, anchorsAt(500n), ON_HOUR, undefined, fn);
    expect(result).toEqual({ written: N, errors: 0 }); // uncapped — every stale token refreshes this call
    expect(sleepCalls.length).toBe(PINNED_READ_STAGGER_BATCHES - 1); // staggered over 4 waves, not one burst

    const rows = (await env.DB.prepare('SELECT token_id, is_baseline FROM balance_snapshots WHERE ts = ? ORDER BY token_id').bind(ON_HOUR).all()).results as any[];
    expect(rows.length).toBe(N);
    expect(rows.every((r) => r.is_baseline === 0)).toBe(true); // refresh rows, not baselines
  });
});

/** Tracks the SQL of every `prepare()` call (`allSql`, in call order) so a test can assert that no statement
 * reads X, and groups bound statements by the `batch()` call they landed in (`batches`) to assert that two
 * statements share one batch(): atomicity a data-state assertion cannot prove. Mirrors materialize.test.ts's
 * `countingDb` Proxy (bind/first/all/run wrapped so D1's `this` receiver is always the raw statement). */
function sqlTrackingDb(realDb: D1Database): { db: D1Database; allSql: string[]; batches: string[][] } {
  const allSql: string[] = [];
  const batches: string[][] = [];
  const sqlOf = new WeakMap<object, string>();
  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, p) {
        if (p === 'bind') return (...a: unknown[]) => wrapStmt((target as any).bind(...a), sql);
        if (p === 'first' || p === 'all' || p === 'run') return (...a: unknown[]) => (target as any)[p](...a);
        return Reflect.get(target, p);
      },
    });
    sqlOf.set(proxy, sql);
    return proxy;
  };
  const proxy = new Proxy(realDb, {
    get(target, prop, receiver) {
      if (prop === 'prepare')
        return (sql: string) => {
          allSql.push(sql);
          return wrapStmt((target as any).prepare(sql), sql);
        };
      if (prop === 'batch')
        return (stmts: D1PreparedStatement[]) => {
          batches.push(stmts.map((s) => sqlOf.get(s) ?? '<unknown-sql>'));
          return (target as any).batch(stmts);
        };
      return Reflect.get(target, prop, receiver);
    },
  }) as D1Database;
  return { db: proxy, allSql, batches };
}

describe('denormalized tokens.last_snapshot_ts', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('staleness reads are one SELECT per 100-token chunk, not one MAX(ts) per token', async () => {
    const NOW = ON_HOUR;
    const TOKEN_C = '0x3333333333333333333333333333333333333333';
    const TOKEN_D = '0x4444444444444444444444444444444444444444';
    const TOKEN_E = '0x5555555555555555555555555555555555555555';
    await seedToken(1, TOKEN_A);
    await seedToken(2, TOKEN_B);
    await seedToken(3, TOKEN_C);
    await seedToken(4, TOKEN_D);
    await seedToken(5, TOKEN_E);

    // The 5-token, mixed-staleness fixture is the equivalence oracle: tokens 2/4 (baseline past
    // HOURLY_STALE_MS) and 5 (never snapshotted) must be due, 1/3 (recent) not, as under a per-token MAX(ts)
    // query.
    await seedSnapshot(1, 100, true, minutesBefore(NOW, 50)); // fresh -> NOT due
    await seedSnapshot(2, 200, true, minutesBefore(NOW, 56)); // stale -> due (refresh)
    await seedSnapshot(3, 300, true, minutesBefore(NOW, 30)); // fresh -> NOT due
    await seedSnapshot(4, 400, true, minutesBefore(NOW, 100)); // stale -> due (refresh)
    // token 5: no seedSnapshot call at all -> never snapshotted -> due (baseline)

    const { db, allSql } = sqlTrackingDb(env.DB);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => {
        throw new Error('should not be called — token 1 not due this tick');
      },
      [callKey(TOKEN_C, totalSupplyData())]: () => {
        throw new Error('should not be called — token 3 not due this tick');
      },
      [callKey(TOKEN_B, totalSupplyData())]: () => u256(2000n),
      [callKey(TOKEN_B, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
      [callKey(TOKEN_D, totalSupplyData())]: () => u256(4000n),
      [callKey(TOKEN_D, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
      [callKey(TOKEN_E, totalSupplyData())]: () => u256(5000n),
      [callKey(TOKEN_E, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [
      { id: 1, address: TOKEN_A, treasuries: [] },
      { id: 2, address: TOKEN_B, treasuries: [] },
      { id: 3, address: TOKEN_C, treasuries: [] },
      { id: 4, address: TOKEN_D, treasuries: [] },
      { id: 5, address: TOKEN_E, treasuries: [] },
    ];

    // No custom sleepFn/staleRefreshCap: with 3 due tokens the default stagger adds only sub-second pauses,
    // but a no-op sleepFn keeps the runtime independent of that mechanism.
    const noopSleep: SleepFn = async () => {};
    const result = await takeSnapshots(db, clients, tokens, anchorsAt(500n), NOW, undefined, noopSleep);
    expect(result).toEqual({ written: 3, errors: 0 }); // tokens 2, 4, 5 — same due set MAX(ts) would have produced

    // No statement in this call reads MAX(ts): staleness comes from the denormalized tokens.last_snapshot_ts.
    expect(allSql.some((sql) => sql.includes('MAX(ts)'))).toBe(false);

    // Equivalence oracle on data state: exactly the tokens a MAX(ts) check would call due got a fresh row.
    expect((await snapshotRows(1)).length).toBe(1); // unchanged — not due
    expect((await snapshotRows(2)).length).toBe(2); // refreshed
    expect((await snapshotRows(3)).length).toBe(1); // unchanged — not due
    expect((await snapshotRows(4)).length).toBe(2); // refreshed
    const t5Rows = await snapshotRows(5);
    expect(t5Rows.length).toBe(1); // fresh baseline
    expect(t5Rows[0].is_baseline).toBe(1);
  });

  it('a snapshot write updates tokens.last_snapshot_ts in the same batch', async () => {
    await seedToken(1, TOKEN_A);
    const { db, batches } = sqlTrackingDb(env.DB);
    const clients = clientsFor({
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(1000n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens: SnapshotToken[] = [{ id: 1, address: TOKEN_A, treasuries: [] }];
    const result = await takeSnapshots(db, clients, tokens, anchorsAt(500n), OFF_HOUR);
    expect(result).toEqual({ written: 1, errors: 0 });

    const row = (await env.DB.prepare('SELECT last_snapshot_ts FROM tokens WHERE id = 1').first()) as any;
    expect(row.last_snapshot_ts).toBe(OFF_HOUR);

    // Atomicity: the UPDATE rode in the same batch() call as the snapshot INSERT, not a separate round trip.
    const batchWithInsert = batches.find((b) => b.some((sql) => sql.includes('INSERT INTO balance_snapshots')));
    expect(batchWithInsert).toBeDefined();
    expect(batchWithInsert!.some((sql) => sql.includes('UPDATE tokens SET last_snapshot_ts'))).toBe(true);
  });
});
