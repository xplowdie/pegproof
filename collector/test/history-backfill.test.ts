import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { REGISTRY, PLATFORM_TREASURY_ADDRESSES } from '../src/registry.gen.js';
import { BACKFILL_BUCKETS_PER_TICK, BACKFILL_CHUNK_BLOCKS, BACKFILL_MAX_LOGS, START_MARGIN_BLOCKS, STALL_ALERT_MS, rebuildBackfilledBuckets, reconcileBackfillQueue } from '../src/history-backfill.js';
import { BUCKET_BLOCKS } from '../src/materialize.js';
import { TRANSFER_TOPIC, buildChunkQueries } from '../src/ingest.js';
import worker from '../src/index.js';
import type { Env } from '../src/env.js';

// The per-tick step that queues tokens new to the registry and settles queued rows. It runs on
// every tick, so it must be idempotent, cheap when nothing is queued, and never guess a start block.
const NOW = '2026-11-02T10:00:00.000Z';
const A = REGISTRY[0]!.address.toLowerCase();
const B = REGISTRY[1]!.address.toLowerCase();
const STRANGER = '0x00000000000000000000000000000000000000ee';

async function resetDb(): Promise<void> {
  for (const s of (schema as string).split(';').map((x) => x.trim()).filter(Boolean)) await env.DB.exec(s.replace(/\s+/g, ' '));
  for (const t of ['alerts_outbox', 'balance_snapshots', 'history_backfill', 'discovery_candidates', 'tokens']) await env.DB.exec(`DELETE FROM ${t}`);
  for (const [id, address] of [[1, A], [2, B], [3, STRANGER]] as const) {
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'unknown', '[]')")
      .bind(id, address, `T${id}`)
      .run();
  }
}

const row = async (tokenId: number) =>
  (await env.DB.prepare('SELECT state, start_block, next_block, end_block, note FROM history_backfill WHERE token_id = ?').bind(tokenId).first()) as any;
const alerts = async () =>
  ((await env.DB.prepare('SELECT severity, alert_type, token_id FROM alerts_outbox ORDER BY id').all()).results ?? []) as any[];
const queue = (tokenId: number, over: Record<string, unknown> = {}) => {
  const r = { start_block: 1_000, next_block: 1_000, end_block: null, queued_at: NOW, updated_at: NOW, ...over };
  return env.DB.prepare("INSERT INTO history_backfill (token_id, state, start_block, next_block, end_block, queued_at, updated_at) VALUES (?, 'queued', ?, ?, ?, ?, ?)")
    .bind(tokenId, r.start_block, r.next_block, r.end_block, r.queued_at, r.updated_at)
    .run();
};
const snapshot = (tokenId: number, block: number, totalSupply: string) =>
  env.DB.prepare("INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply) VALUES (?, ?, ?, '0xabc', ?)")
    .bind(tokenId, NOW, block, totalSupply)
    .run();
const done = (tokenId: number) =>
  env.DB.prepare("INSERT INTO history_backfill (token_id, state, queued_at, updated_at) VALUES (?, 'done', ?, ?)").bind(tokenId, NOW, NOW).run();

describe('reconcileBackfillQueue', () => {
  beforeEach(resetDb);

  it('a fresh database queues nothing', async () => {
    expect(await reconcileBackfillQueue(env.DB, NOW)).toBeNull();
    expect(((await env.DB.prepare('SELECT COUNT(*) AS n FROM history_backfill').first()) as any).n).toBe(0);
  });

  it('a token without a row is queued from its discovery block minus the margin, once', async () => {
    await done(1);
    await done(3);
    await env.DB.prepare("INSERT INTO discovery_candidates (address, first_block, last_block, mint_count, first_seen_at) VALUES (?, 100102763, 100953623, 20, ?)")
      .bind(B, NOW)
      .run();
    expect(await reconcileBackfillQueue(env.DB, NOW)).toMatch(/queued=1/);
    const start = 100_102_763 - START_MARGIN_BLOCKS;
    expect(START_MARGIN_BLOCKS).toBe(855_000);
    expect(await row(2)).toEqual({ state: 'queued', start_block: start, next_block: start, end_block: null, note: null });
    expect(await reconcileBackfillQueue(env.DB, NOW)).toBeNull();
    expect(await row(2)).toEqual({ state: 'queued', start_block: start, next_block: start, end_block: null, note: null });
  });

  // Inclusive: the first snapshot's own block can sit at or below the cursor live ingest had already
  // passed without this token's address (finalized anchors advance in jumps), and the history proof
  // counts that block. R0 pairs (B1, B2], so events at the first snapshot's block are never in a pair.
  it('end_block is the first snapshot block', async () => {
    await queue(1);
    await snapshot(1, 100_300_000, '5');
    await snapshot(1, 100_200_000, '4');
    await reconcileBackfillQueue(env.DB, NOW);
    expect((await row(1)).end_block).toBe(100_200_000);
  });

  it('no discovery record: zero first supply is loaded, any other supply is manual with one review alert', async () => {
    await queue(1, { start_block: null, next_block: null });
    await queue(2, { start_block: null, next_block: null });
    await snapshot(1, 500, '0');
    await snapshot(2, 600, '7');
    await reconcileBackfillQueue(env.DB, NOW);
    expect((await row(1)).state).toBe('loaded');
    expect((await row(2)).state).toBe('manual');
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_manual', token_id: 2 }]);
  });

  it('a queued row past its end is loaded', async () => {
    await queue(1, { next_block: 2_000, end_block: 1_999 });
    await reconcileBackfillQueue(env.DB, NOW);
    expect((await row(1)).state).toBe('loaded');
  });

  it('a queued token missing from the registry turns manual', async () => {
    await queue(3, { end_block: 5_000 });
    await reconcileBackfillQueue(env.DB, NOW);
    expect(await row(3)).toMatchObject({ state: 'manual', note: 'not in registry' });
  });

  it('a queued row idle for 6 hours raises one backfill_stalled alert a day', async () => {
    const stale = new Date(Date.parse(NOW) - STALL_ALERT_MS - 60_000).toISOString();
    await queue(1, { end_block: 5_000, updated_at: stale });
    await reconcileBackfillQueue(env.DB, NOW);
    await reconcileBackfillQueue(env.DB, new Date(Date.parse(NOW) + 600_000).toISOString());
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_stalled', token_id: 1 }]);
  });

  // TTEQ on 2026-11-20: queued at 14:20 behind ANT, whose load took until 02:00; its row did not move
  // while it waited, and at 20:30 it raised "has not advanced for 6 h" although the lane was busy.
  it('a ready row waiting behind the lane head raises nothing; only a stalled head does', async () => {
    const stale = new Date(Date.parse(NOW) - STALL_ALERT_MS - 60_000).toISOString();
    const earlier = new Date(Date.parse(NOW) - 2 * STALL_ALERT_MS).toISOString();
    await queue(1, { end_block: 5_000, queued_at: earlier, updated_at: NOW });
    await queue(2, { end_block: 5_000, queued_at: stale, updated_at: stale });
    await reconcileBackfillQueue(env.DB, NOW);
    expect(await alerts()).toEqual([]);

    await env.DB.prepare('UPDATE history_backfill SET updated_at = ? WHERE token_id = 1').bind(stale).run();
    await reconcileBackfillQueue(env.DB, NOW);
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_stalled', token_id: 1 }]);
  });

  it('a missing table is a no-op', async () => {
    await env.DB.exec('DROP TABLE history_backfill');
    expect(await reconcileBackfillQueue(env.DB, NOW)).toBeNull();
  });
});

// The relay's read of what to fetch next. It reads and never writes: the tick owns every state
// change except the POST's next_block advance. No RPC call happens on this path.
const ROUTE_TOKEN = 'history-backfill-test-token';
const routeEnv = () => ({ ...env, DEBUG_TRIGGER_TOKEN: ROUTE_TOKEN }) as unknown as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const getNext = async (query = '', auth: string | null = ROUTE_TOKEN) => {
  const headers: Record<string, string> = auth ? { Authorization: `Bearer ${auth}` } : {};
  return worker.fetch(new Request(`https://collector.test/__backfill/next${query}`, { headers }), routeEnv(), ctx);
};
const cursorAt = (block: number) =>
  env.DB.prepare("INSERT OR REPLACE INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, '0x0', ?)").bind(block, NOW).run();

describe('GET /__backfill/next', () => {
  beforeEach(async () => {
    await resetDb();
    await cursorAt(200_000_000);
  });

  it('answers 404 without the bearer token', async () => {
    const res = await getNext('', null);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('');
  });

  it('is idle without the table, while ingest is behind, and with nothing ready', async () => {
    await queue(1, { start_block: 1_000, next_block: 1_000, end_block: null });
    expect(await (await getNext()).json()).toEqual({ idle: true, reason: 'nothing-queued' });
    await env.DB.prepare("INSERT INTO ticks (ts, anchor_block, ok) VALUES (?, 200000005, 1)").bind(NOW).run();
    expect(await (await getNext()).json()).toEqual({ idle: true, reason: 'ingest-behind' });
    await env.DB.exec('DROP TABLE history_backfill');
    expect(await (await getNext()).json()).toEqual({ idle: true, reason: 'no-table' });
  });

  it('serves the oldest ready queued token from next_block, capped at the chunk size or end_block', async () => {
    await queue(1, { start_block: 5_000, next_block: 5_000, end_block: 900_000 });
    await env.DB.prepare("UPDATE history_backfill SET queued_at = '2026-11-01T00:00:00.000Z' WHERE token_id = 1").run();
    await queue(2, { start_block: 7_000, next_block: 8_000, end_block: 30_000 });
    await env.DB.prepare("UPDATE history_backfill SET queued_at = '2026-10-31T00:00:00.000Z' WHERE token_id = 2").run();
    const body = (await (await getNext()).json()) as any;
    const entry = REGISTRY[1]!;
    const { queries } = buildChunkQueries(new Map([[B, { id: 2, treasuries: entry.treasuries, redemptions: entry.redemptions }]]));
    expect(body).toEqual({
      upToDate: false,
      lane: 'backfill',
      tokenId: 2,
      fromBlock: '8000',
      toBlock: '30000',
      anchor: { number: '30000', hash: null },
      addresses: [B],
      queries,
      discoveryQuery: null,
    });
    await env.DB.prepare("UPDATE history_backfill SET state = 'loaded' WHERE token_id = 2").run();
    const next = (await (await getNext()).json()) as any;
    expect([next.tokenId, next.fromBlock, next.toBlock]).toEqual([1, '5000', String(5_000 + Number(BACKFILL_CHUNK_BLOCKS) - 1)]);
    expect(BACKFILL_CHUNK_BLOCKS).toBe(50_000n);
  });

  it('max_blocks shrinks the span and never grows it', async () => {
    await queue(1, { start_block: 5_000, next_block: 5_000, end_block: 900_000 });
    expect(((await (await getNext('?max_blocks=1000')).json()) as any).toBlock).toBe('5999');
    expect(((await (await getNext('?max_blocks=999999')).json()) as any).toBlock).toBe('54999');
    expect(((await (await getNext('?max_blocks=abc')).json()) as any).toBlock).toBe('54999');
  });
});

// The relay posts one fetched chunk. It is written exactly as live ingest writes events, with no
// detector rows and no cursor move, and only when it is the chunk the row is waiting for.
const TREASURY = PLATFORM_TREASURY_ADDRESSES[0]!;
const ZERO = '0x0000000000000000000000000000000000000000';
const USER = '0x0000000000000000000000000000000000001234';
const t32 = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0');
const h32 = (seed: string) => '0x' + seed.padEnd(64, '0').slice(0, 64);
const backfillLog = (from: string, to: string, block: number, i: number, over: Record<string, unknown> = {}) => ({
  address: B,
  blockHash: h32('b' + block),
  blockNumber: '0x' + block.toString(16),
  data: '0x' + (1000n + BigInt(i)).toString(16).padStart(64, '0'),
  logIndex: '0x' + i.toString(16),
  topics: [TRANSFER_TOPIC, t32(from), t32(to)],
  transactionHash: h32('a' + i.toString(16)),
  ...over,
});
const post = (body: unknown) =>
  worker.fetch(
    new Request('https://collector.test/__backfill', { method: 'POST', headers: { Authorization: `Bearer ${ROUTE_TOKEN}` }, body: JSON.stringify(body) }),
    routeEnv(),
    ctx
  );
const fourKinds = () => [
  backfillLog(ZERO, TREASURY, 8_000, 1),
  backfillLog(TREASURY, USER, 8_001, 2),
  backfillLog(USER, ZERO, 8_002, 3),
  backfillLog(USER, TREASURY, 8_003, 4),
];
const count = async (sql: string) => ((await env.DB.prepare(sql).first()) as any).n as number;

describe('POST /__backfill', () => {
  beforeEach(async () => {
    await resetDb();
    await cursorAt(200_000_000);
    await queue(2, { start_block: 8_000, next_block: 8_000, end_block: 30_000 });
  });

  it('writes the chunk like live ingest, without detector rows or a cursor move', async () => {
    const res = await post({ tokenId: 2, fromBlock: '8000', toBlock: '9999', logs: fourKinds() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ inserted: 4, nextBlock: '10000', done: false });
    const kinds = ((await env.DB.prepare('SELECT kind FROM events WHERE token_id = 2 ORDER BY block').all()).results ?? []).map((r: any) => r.kind);
    expect(kinds).toEqual(['mint', 'issue', 'burn', 'redeem']);
    expect(await count('SELECT COUNT(*) AS n FROM ingest_dirty')).toBe(0);
    expect(await count('SELECT last_block AS n FROM cursors WHERE id = 1')).toBe(200_000_000);
    expect(await row(2)).toMatchObject({ state: 'queued', next_block: 10_000 });
  });

  it('the last chunk marks the token loaded', async () => {
    const res = await post({ tokenId: 2, fromBlock: '8000', toBlock: '30000', logs: [] });
    expect(await res.json()).toEqual({ inserted: 0, nextBlock: '30001', done: true });
    expect((await row(2)).state).toBe('loaded');
  });

  it('the same chunk posted twice: the second is 409 stale and leaves no duplicate events', async () => {
    await post({ tokenId: 2, fromBlock: '8000', toBlock: '9999', logs: fourKinds() });
    const again = await post({ tokenId: 2, fromBlock: '8000', toBlock: '9999', logs: fourKinds() });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ stale: true, nextBlock: '10000', state: 'queued' });
    expect(await count('SELECT COUNT(*) AS n FROM events')).toBe(4);
  });

  it('a log from another contract, or an Approval of the same contract, rejects the whole chunk', async () => {
    const foreign = backfillLog(ZERO, TREASURY, 8_005, 9, { address: A });
    const approval = backfillLog(USER, TREASURY, 8_006, 10, { topics: [h32('8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'), t32(USER), t32(TREASURY)] });
    for (const bad of [foreign, approval]) {
      const res = await post({ tokenId: 2, fromBlock: '8000', toBlock: '9999', logs: [...fourKinds(), bad] });
      expect(res.status).toBe(400);
    }
    expect(await count('SELECT COUNT(*) AS n FROM events')).toBe(0);
    expect((await row(2)).next_block).toBe(8_000);
  });

  it('more logs than the cap is a 400 with retryMaxBlocks and writes nothing', async () => {
    expect(BACKFILL_MAX_LOGS).toBe(500);
    const many = Array.from({ length: BACKFILL_MAX_LOGS + 1 }, (_, i) => backfillLog(ZERO, TREASURY, 8_000 + (i % 2_000), i + 1));
    const res = await post({ tokenId: 2, fromBlock: '8000', toBlock: '9999', logs: many });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).retryMaxBlocks).toBe('1000');
    expect(await count('SELECT COUNT(*) AS n FROM events')).toBe(0);
  });

  it('a range past end_block, wider than the chunk size, or a bad tokenId is a 400', async () => {
    expect((await post({ tokenId: 2, fromBlock: '8000', toBlock: '30001', logs: [] })).status).toBe(400);
    await env.DB.prepare('UPDATE history_backfill SET end_block = 900000 WHERE token_id = 2').run();
    expect((await post({ tokenId: 2, fromBlock: '8000', toBlock: '58000', logs: [] })).status).toBe(400);
    expect((await post({ tokenId: '2', fromBlock: '8000', toBlock: '9000', logs: [] })).status).toBe(400);
    expect((await row(2)).next_block).toBe(8_000);
  });
});

// A loaded token's buckets are rebuilt from its events, absolutely, so the full-history proof (which
// sums whole buckets) can see the backfilled history. Runs in the tick's locked publish steps.
const loaded = (tokenId: number, over: Record<string, unknown> = {}) => {
  const r = { start_block: 100_000, end_block: 150_000, bucket_next: null, ...over };
  return env.DB.prepare("INSERT INTO history_backfill (token_id, state, start_block, next_block, end_block, bucket_next, queued_at, updated_at) VALUES (?, 'loaded', ?, ?, ?, ?, ?, ?)")
    .bind(tokenId, r.start_block, r.end_block === null ? null : (r.end_block as number) + 1, r.end_block, r.bucket_next, NOW, NOW)
    .run();
};
let logIndex = 0;
const event = (tokenId: number, block: number, kind: string, value: string) =>
  env.DB.prepare("INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (?, ?, '0xb', ?, ?, '0x1', '0x2', ?, ?)")
    .bind(tokenId, block, `0xtx${block}`, logIndex++, value, kind)
    .run();
const bucketRows = async (tokenId: number) =>
  ((await env.DB.prepare('SELECT bucket, mint_count, mint_amount, burn_count, burn_amount FROM events_buckets WHERE token_id = ? ORDER BY bucket').bind(tokenId).all()).results ?? []) as any[];

describe('rebuildBackfilledBuckets', () => {
  beforeEach(resetDb);

  it("rebuilds the loaded range's buckets from events, the end bucket's live events included", async () => {
    expect(BUCKET_BLOCKS).toBe(36_000);
    await loaded(1);
    await event(1, 100_500, 'mint', '10');
    await event(1, 149_000, 'burn', '3');
    await event(1, 160_000, 'mint', '7');
    await event(1, 300_000, 'mint', '99');
    await env.DB.prepare("INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, updated_at) VALUES (1, 4, 1, '7', ?)").bind(NOW).run();
    expect(await rebuildBackfilledBuckets(env.DB, NOW)).toMatch(/verifying/);
    expect(await bucketRows(1)).toEqual([
      { bucket: 2, mint_count: 1, mint_amount: '10', burn_count: 0, burn_amount: '0' },
      { bucket: 4, mint_count: 1, mint_amount: '7', burn_count: 1, burn_amount: '3' },
    ]);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
    expect((await env.DB.prepare('SELECT bucket_next FROM history_backfill WHERE token_id = 1').first() as any).bucket_next).toBe(5 * 36_000);
  });

  it('a long range takes several ticks, then the row is verifying', async () => {
    expect(BACKFILL_BUCKETS_PER_TICK).toBe(100);
    await loaded(1, { start_block: 0, end_block: 150 * 36_000 });
    await event(1, 10, 'mint', '1');
    await event(1, 120 * 36_000, 'mint', '2');
    await rebuildBackfilledBuckets(env.DB, NOW);
    expect(await row(1)).toMatchObject({ state: 'loaded' });
    expect((await bucketRows(1)).map((b) => b.bucket)).toEqual([0]);
    await rebuildBackfilledBuckets(env.DB, NOW);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
    expect((await bucketRows(1)).map((b) => b.bucket)).toEqual([0, 120]);
  });

  it('a loaded row with no start goes to verifying without rebuilding anything', async () => {
    await loaded(1, { start_block: null, end_block: null });
    await rebuildBackfilledBuckets(env.DB, NOW);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
    expect(await bucketRows(1)).toEqual([]);
  });

  it('nothing loaded, or no table: no note', async () => {
    await queue(1);
    expect(await rebuildBackfilledBuckets(env.DB, NOW)).toBeNull();
    await env.DB.exec('DROP TABLE history_backfill');
    expect(await rebuildBackfilledBuckets(env.DB, NOW)).toBeNull();
  });
});

// verifying → done only on a history proof checked after the row entered verifying.
const verifying = (tokenId: number, since: string) =>
  env.DB.prepare("INSERT INTO history_backfill (token_id, state, start_block, next_block, end_block, queued_at, updated_at) VALUES (?, 'verifying', 1, 2, 1, ?, ?)")
    .bind(tokenId, since, since)
    .run();
const proof = (tokenId: number, status: string, checkedAt: string, diff = '0') =>
  env.DB.prepare("INSERT OR REPLACE INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (?, 10, '0', '0', ?, ?, ?)")
    .bind(tokenId, diff, status, checkedAt)
    .run();
const LATER = '2026-11-02T11:00:00.000Z';

describe('the verdict on a verifying token', () => {
  beforeEach(resetDb);

  it('a match checked after verifying began marks the token done', async () => {
    await verifying(1, NOW);
    await proof(1, 'match', LATER);
    await reconcileBackfillQueue(env.DB, LATER);
    expect(await row(1)).toMatchObject({ state: 'done' });
    expect(await alerts()).toEqual([]);
  });

  it('a mismatch marks it manual with one backfill_mismatch review alert', async () => {
    await verifying(1, NOW);
    await proof(1, 'mismatch', LATER, '-42');
    await reconcileBackfillQueue(env.DB, LATER);
    await reconcileBackfillQueue(env.DB, LATER);
    expect(await row(1)).toMatchObject({ state: 'manual' });
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_mismatch', token_id: 1 }]);
  });

  it('an older proof, or ledger-behind, waits', async () => {
    await verifying(1, NOW);
    await proof(1, 'match', '2026-11-02T09:00:00.000Z');
    await verifying(2, NOW);
    await proof(2, 'ledger-behind', LATER);
    await reconcileBackfillQueue(env.DB, LATER);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
    expect(await row(2)).toMatchObject({ state: 'verifying' });
  });
});

// The verifying stamp, the manual close-out path and a verifying row that waits.
describe('verifying stamp, close-out and waiting rows', () => {
  beforeEach(resetDb);

  // A tick's nowIso is its start (a cron tick's is even its scheduled time), while the rebuild writes
  // later inside the lock: an overlapping tick's proof could carry a later nowIso yet read the
  // buckets before the rebuild. The real clock at the write closes that.
  it('the verifying stamp is the wall-clock time of the rebuild write, not the tick start', async () => {
    await loaded(1, { start_block: null, end_block: null });
    const before = new Date().toISOString();
    await rebuildBackfilledBuckets(env.DB, '2026-01-01T00:00:00.000Z');
    const r = (await env.DB.prepare('SELECT state, updated_at FROM history_backfill WHERE token_id = 1').first()) as any;
    expect(r.state).toBe('verifying');
    expect(r.updated_at >= before).toBe(true);
  });

  // The close-out after a manual backfill sets the row back to loaded: the rebuild must start at the
  // token's first event, not at a start_block that was late (or missing) in the first place.
  it('a rebuild from scratch starts at the token\'s first event, whatever start_block says', async () => {
    await loaded(1, { start_block: 500_000, end_block: 600_000 });
    await event(1, 100_500, 'mint', '10');
    await event(1, 590_000, 'burn', '1');
    await rebuildBackfilledBuckets(env.DB, NOW);
    expect((await bucketRows(1)).map((b) => b.bucket)).toEqual([2, 16]);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
  });

  it('a loaded row with no start but with events rebuilds from its first event', async () => {
    await loaded(1, { start_block: null, end_block: 150_000 });
    await event(1, 100_500, 'mint', '10');
    await rebuildBackfilledBuckets(env.DB, NOW);
    expect((await bucketRows(1)).map((b) => b.bucket)).toEqual([2]);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
  });

  it('a verifying row idle for 6 hours raises one backfill_stalled alert a day', async () => {
    await verifying(1, new Date(Date.parse(NOW) - STALL_ALERT_MS - 60_000).toISOString());
    await reconcileBackfillQueue(env.DB, NOW);
    await reconcileBackfillQueue(env.DB, new Date(Date.parse(NOW) + 600_000).toISOString());
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_stalled', token_id: 1 }]);
    expect(await row(1)).toMatchObject({ state: 'verifying' });
  });

  it('a verifying token missing from the registry turns manual', async () => {
    await verifying(3, NOW);
    await reconcileBackfillQueue(env.DB, NOW);
    expect(await row(3)).toMatchObject({ state: 'manual', note: 'not in registry' });
  });
});

// A refusal must either shrink the range or take the row out of the queue: one the relay can only
// repeat would re-fetch the same chunk from the public RPC every run. And a row that stops moving in
// any state raises an alert.
describe('dense chunks and rows that stop moving', () => {
  beforeEach(async () => {
    await resetDb();
    await cursorAt(200_000_000);
  });

  // A mint to a treasury matches two of the four queries, and the relay posts the results unmerged.
  it('the log cap counts distinct events: a log posted twice counts once', async () => {
    await queue(2, { start_block: 8_000, next_block: 8_000, end_block: 30_000 });
    const unique = Array.from({ length: BACKFILL_MAX_LOGS }, (_, i) => backfillLog(ZERO, TREASURY, 8_000 + (i % 2_000), i + 1));
    const res = await post({ tokenId: 2, fromBlock: '8000', toBlock: '9999', logs: [...unique, ...unique] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).inserted).toBe(BACKFILL_MAX_LOGS);
  });

  it('a single block over the cap turns the row manual with one backfill_manual alert, and offers no retry', async () => {
    await queue(2, { start_block: 8_000, next_block: 8_000, end_block: 30_000 });
    const many = Array.from({ length: BACKFILL_MAX_LOGS + 1 }, (_, i) => backfillLog(ZERO, TREASURY, 8_000, i + 1));
    const res = await post({ tokenId: 2, fromBlock: '8000', toBlock: '8000', logs: many });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).retryMaxBlocks).toBeUndefined();
    expect(await row(2)).toMatchObject({ state: 'manual' });
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_manual', token_id: 2 }]);
    expect(await count('SELECT COUNT(*) AS n FROM events')).toBe(0);
  });

  // A rebuild that throws on every tick, or that every tick skips, leaves the row loaded.
  it('a loaded row idle for 6 hours raises one backfill_stalled alert a day', async () => {
    await loaded(1);
    const stale = new Date(Date.parse(NOW) - STALL_ALERT_MS - 60_000).toISOString();
    await env.DB.prepare('UPDATE history_backfill SET updated_at = ? WHERE token_id = 1').bind(stale).run();
    await reconcileBackfillQueue(env.DB, NOW);
    await reconcileBackfillQueue(env.DB, new Date(Date.parse(NOW) + 600_000).toISOString());
    expect(await alerts()).toEqual([{ severity: 'review', alert_type: 'backfill_stalled', token_id: 1 }]);
    expect(await row(1)).toMatchObject({ state: 'loaded' });
  });
});
