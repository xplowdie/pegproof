import { describe, it, expect, beforeAll } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { encodeAbiParameters } from 'viem';
import { applySchema } from './helpers/schema.js';
import { MULT_TOPICS, SAFETY_BLOCKS, runTick, type Env } from '../src/index.js';
import { MULT_READ_SQL, multReadCapped, multReadSql, toMultiplierEvents, type MultReadRow } from '../src/public-read.js';

const db = (rawEnv as { DB: D1Database }).DB;
const ENV: Env = { DB: db, HYPERSYNC_URL: 'https://hs.example/query', HYPERSYNC_TOKEN: 'not-a-real-token' };
const SOXX = '0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38';
const OTHER = '0x00000000000000000000000000000000000000aa';
const NOW = '2026-11-09T12:00:00.000Z';

interface ChainLog { block: number; time: number; tx: string; index: number; address: string; topic0: string; data: string }
const uint = (...v: bigint[]) => encodeAbiParameters(v.map(() => ({ type: 'uint256' })), v);
const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');

const SOXX_LOGS: ChainLog[] = [
  { block: 105928538, time: 1793798191, tx: tx(1), index: 18, address: SOXX, topic0: MULT_TOPICS.UIMultiplierUpdated, data: uint(1000450838210425960n, 3001352514631277879n, 1793802600n) },
  { block: 106055512, time: 1793811324, tx: tx(2), index: 22, address: SOXX, topic0: MULT_TOPICS.UIMultiplierUpdated, data: uint(3001352514631277879n, 1000450838210425960n, 1793813520n) },
  { block: 106372093, time: 1793844038, tx: tx(3), index: 9, address: SOXX, topic0: MULT_TOPICS.UIMultiplierUpdated, data: uint(1000450838210425960n, 3001352514631277880n, 1793889000n) },
  { block: 106764982, time: 1793884541, tx: tx(4), index: 2, address: SOXX, topic0: MULT_TOPICS.UIMultiplierUpdated, data: uint(1000450838210425960n, 1000450838210425960n, 1793889000n) },
  { block: 106765009, time: 1793884544, tx: tx(5), index: 4, address: SOXX, topic0: MULT_TOPICS.UIMultiplierUpdated, data: uint(1000450838210425960n, 3001352514631277880n, 1793889000n) },
];

/** A HyperSync stand-in: answers [from_block, to_block) up to the archive height, all pages at once. */
function hypersync(world: { logs: ChainLog[]; archive: number; status?: number }, calls: { n: number; bodies?: any[] } = { n: 0 }): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls.n++;
    if (world.status) return new Response('slow down', { status: world.status });
    const body = JSON.parse(String(init?.body));
    calls.bodies?.push(body);
    const wanted = new Set<string>(body.logs[0].address);
    const end = Math.min(body.to_block, world.archive + 1);
    const logs = world.logs.filter((l) => l.block >= body.from_block && l.block < end && wanted.has(l.address));
    const chunk = {
      logs: logs.map((l) => ({ block_number: l.block, transaction_hash: l.tx, log_index: l.index, address: l.address, data: l.data, topic0: l.topic0 })),
      blocks: logs.map((l) => ({ number: l.block, timestamp: '0x' + l.time.toString(16) })),
      transactions: [],
    };
    return Response.json({ data: [chunk], next_block: end, archive_height: world.archive });
  }) as typeof fetch;
}
const deps = (fetchFn: typeof fetch) => ({ fetchFn, sleepFn: async () => {} });
const cursor = async () => db.prepare('SELECT last_block, updated_at FROM mult_cursor WHERE id = 1').first<{ last_block: number; updated_at: string }>();
const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM mult_events').first<{ n: number }>())!.n;

describe('the multiplier tick', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('ingests the SOXX events and advances the cursor; a replay adds nothing', async () => {
    const world = { logs: SOXX_LOGS, archive: 110_000_000 };
    await runTick(ENV, deps(hypersync(world)), NOW, [SOXX]);
    expect(await count()).toBe(5);
    expect((await cursor())?.last_block).toBe(110_000_000 - SAFETY_BLOCKS);
    const first = await db.prepare('SELECT * FROM mult_events ORDER BY block LIMIT 1').first<any>();
    expect(first).toMatchObject({ block: 105928538, block_time: 1793798191, address: SOXX, event: 'UIMultiplierUpdated', old: '1000450838210425960', new: '3001352514631277879', effective_at: 1793802600 });
    await db.prepare('UPDATE mult_cursor SET last_block = 0').run();
    await runTick(ENV, deps(hypersync(world)), NOW, [SOXX]);
    expect(await count()).toBe(5);
  });

  it('the cursor moves on a page with no logs, never past the safe head', async () => {
    const world = { logs: [] as ChainLog[], archive: 50_000 };
    await runTick(ENV, deps(hypersync(world)), NOW, [SOXX]);
    expect(await cursor()).toEqual({ last_block: 50_000 - SAFETY_BLOCKS, updated_at: NOW });
    const later = '2026-11-09T12:10:00.000Z';
    world.archive = 50_100;
    await runTick(ENV, deps(hypersync(world)), later, [SOXX]);
    expect(await cursor()).toEqual({ last_block: 50_100 - SAFETY_BLOCKS, updated_at: later });
  });

  it('a log past the safe head waits for a later tick', async () => {
    const near = { ...SOXX_LOGS[0], block: 49_500 };
    await runTick(ENV, deps(hypersync({ logs: [near], archive: 50_000 })), NOW, [SOXX]);
    expect(await count()).toBe(0);
    await runTick(ENV, deps(hypersync({ logs: [near], archive: 53_000 })), NOW, [SOXX]);
    expect(await count()).toBe(1);
  });

  it('a HyperSync 429 twice leaves the cursor where it was and the tick resolves', async () => {
    await runTick(ENV, deps(hypersync({ logs: [], archive: 1000 + SAFETY_BLOCKS })), '2026-11-09T00:00:00.000Z', [SOXX]);
    const calls = { n: 0 };
    await expect(runTick(ENV, deps(hypersync({ logs: [], archive: 9_000, status: 429 }, calls)), NOW, [SOXX])).resolves.toMatchObject({ error: expect.stringMatching(/429/) });
    expect(calls.n).toBe(2);
    expect(await cursor()).toEqual({ last_block: 1000, updated_at: '2026-11-09T00:00:00.000Z' });
  });

  it('asks HyperSync for the given addresses only, and stores nothing else', async () => {
    const stray = { ...SOXX_LOGS[0], tx: tx(20), address: OTHER };
    const calls = { n: 0, bodies: [] as any[] };
    await runTick(ENV, deps(hypersync({ logs: [...SOXX_LOGS, stray], archive: 110_000_000 }, calls)), NOW, [SOXX]);
    expect(calls.bodies[0].logs[0].address).toEqual([SOXX]);
    expect(await count()).toBe(5);
  });

  it('a changed address set reads the chain again from the start, keeping what it has', async () => {
    const stray = { ...SOXX_LOGS[0], tx: tx(21), address: OTHER };
    const world = { logs: [...SOXX_LOGS, stray], archive: 110_000_000 };
    await runTick(ENV, deps(hypersync(world)), NOW, [SOXX]);
    expect(await count()).toBe(5);
    const calls = { n: 0, bodies: [] as any[] };
    await runTick(ENV, deps(hypersync(world, calls)), NOW, [SOXX, OTHER]);
    expect(calls.bodies[0].from_block).toBe(0);
    expect(await count()).toBe(6);
    expect((await cursor())?.last_block).toBe(110_000_000 - SAFETY_BLOCKS);
  });

  it('stores cancels and legacy updates with their own fields', async () => {
    const logs: ChainLog[] = [
      { block: 10, time: 1_790_000_000, tx: tx(7), index: 0, address: OTHER, topic0: MULT_TOPICS.UIMultiplierUpdateCancelled, data: uint(5n, 1_790_009_000n) },
      { block: 11, time: 1_790_000_100, tx: tx(8), index: 1, address: OTHER, topic0: MULT_TOPICS.MultiplierUpdated, data: uint(6n) },
    ];
    await runTick(ENV, deps(hypersync({ logs, archive: 20_000 })), NOW, [OTHER]);
    const rows = (await db.prepare('SELECT event, old, new, effective_at FROM mult_events ORDER BY block').all<any>()).results;
    expect(rows).toEqual([
      { event: 'UIMultiplierUpdateCancelled', old: null, new: '5', effective_at: 1_790_009_000 },
      { event: 'MultiplierUpdated', old: null, new: '6', effective_at: 1_790_000_100 },
    ]);
  });
});

describe('the public read', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('returns the cursor with no events', async () => {
    await db.prepare("INSERT INTO mult_cursor (id, last_block, updated_at) VALUES (1, 77, '2026-11-09T00:00:00.000Z')").run();
    const row = await db.prepare(MULT_READ_SQL).first<MultReadRow>();
    expect(row).toEqual({ events_json: '[]', last_block: 77, cursor_updated_at: '2026-11-09T00:00:00.000Z' });
  });

  it('stops at the cap so a flood of rows cannot grow the read', async () => {
    for (let i = 0; i < 5; i++) {
      await db.prepare("INSERT INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at) VALUES (?, 100, ?, 0, ?, 'UIMultiplierUpdated', '1', '2', 50)").bind(i, tx(100 + i), SOXX).run();
    }
    const capped = (await db.prepare(multReadSql(3)).first<MultReadRow>())!;
    expect(JSON.parse(capped.events_json)).toHaveLength(4);
    expect(multReadCapped(capped, 3)).toBe(true);
    const all = (await db.prepare(MULT_READ_SQL).first<MultReadRow>())!;
    expect(multReadCapped(all)).toBe(false);
  });

  it("maps events to the rule's input and drops addresses outside the registry", async () => {
    await runTick(ENV, deps(hypersync({ logs: SOXX_LOGS, archive: 110_000_000 })), NOW, [SOXX]);
    await db.prepare("INSERT INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at) VALUES (5, 100, ?, 0, ?, 'UIMultiplierUpdated', '1', '2', 50)").bind(tx(9), OTHER).run();
    await db.prepare("INSERT INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at) VALUES (6, 100, ?, 0, ?, 'UIMultiplierUpdateCancelled', NULL, '2', 900)").bind(tx(10), SOXX).run();
    await db.prepare("INSERT INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at) VALUES (7, 100, ?, 0, ?, 'MultiplierUpdated', NULL, '3', 100)").bind(tx(11), SOXX).run();
    const row = (await db.prepare(MULT_READ_SQL).first<MultReadRow>())!;
    const events = toMultiplierEvents(row, (a) => (a === SOXX ? 'SOXX' : null));
    expect(events.every((e) => e.token === SOXX && e.underlying === 'SOXX' && e.chain_id === 4663)).toBe(true);
    expect(events.map((e) => [e.block, e.kind])).toEqual([
      [6, 'cancelled'],
      [7, 'instant'],
      [105928538, 'scheduled'],
      [106055512, 'scheduled'],
      [106372093, 'scheduled'],
      [106764982, 'scheduled'],
      [106765009, 'scheduled'],
    ]);
  });
});
