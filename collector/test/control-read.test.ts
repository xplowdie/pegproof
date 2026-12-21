import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { CONTROL_CURSOR_KEY, CONTROL_LIVE_KEY, CONTROL_PAGES_PER_TICK, CONTROL_READ_AT_KEY, HyperSyncRateLimited, readControlEvents } from '../src/control-read.js';
import { CONTROL_TOPICS, MULTIPLIER_TOPICS, REGISTRY_FIRST_BLOCK, ROLE_REGISTRY } from '../src/control-events.js';
import type { Env } from '../src/env.js';

const db = env.DB as D1Database;
const ENV = { DB: db, RH_RPC: 'https://unused.invalid', ANCHOR_MODE: 'alchemy-finalized', HYPERSYNC_TOKEN: 'not-a-real-token', HYPERSYNC_RH_URL: 'https://hs.example/query' } as Env;
const NOW = '2026-11-18T21:00:00.000Z';
const ANCHOR = 117_600_000;
const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');

let n = 0;
function log(event: keyof typeof CONTROL_TOPICS, block: number, account: string | null = '0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff') {
  return {
    block_number: block,
    log_index: 0,
    transaction_hash: '0x' + (++n).toString(16).padStart(64, '0'),
    address: ROLE_REGISTRY,
    data: '0x',
    topic0: CONTROL_TOPICS[event],
    topic1: account ? pad(account) : null,
  };
}

// A scheduled x3 change of SOXX, as a registry token's log.
const SOXX = '0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38';
const words = (...v: bigint[]) => '0x' + v.map((x) => x.toString(16).padStart(64, '0')).join('');
function mlog(block: number) {
  return {
    block_number: block,
    log_index: 18,
    transaction_hash: '0x9120b4256309caa0ba67b4496e53cd6c08ea4168450d952525f85c79c4d2620f',
    address: SOXX,
    data: words(1000450838210425960n, 3001352514631277879n, 1793802600n),
    topic0: MULTIPLIER_TOPICS.UIMultiplierUpdated,
    topic1: null,
  };
}
const seedSoxx = () =>
  db.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'SOXX', 18, 'treasury', '[]')").bind(SOXX).run();
const multiplierRows = async () =>
  (await db.prepare('SELECT tx_hash, log_index, block, ts, token, event, old, new, effective_at FROM multiplier_events').all()).results ?? [];

interface Page { logs: (ReturnType<typeof log> | ReturnType<typeof mlog>)[]; next_block: number; status?: number }
/** HyperSync stub: answers the pages in order and records each request body. */
function hs(pages: Page[], seen: unknown[] = [], signals: unknown[] = []): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    signals.push(init?.signal);
    const p = pages.shift();
    if (!p) throw new Error('no more pages');
    if (p.status) return new Response('busy', { status: p.status });
    const blocks = [...new Set(p.logs.map((l) => l.block_number))].map((b) => ({ number: b, timestamp: '0x' + (1_780_000_000 + b).toString(16) }));
    return Response.json({ data: [{ logs: p.logs, blocks }], next_block: p.next_block, archive_height: ANCHOR + 10 });
  }) as typeof fetch;
}

const meta = async (key: string) => (await db.prepare('SELECT value FROM collector_meta WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
const rows = async () => (await db.prepare('SELECT COUNT(*) n FROM control_events').first<{ n: number }>())!.n;
const alerts = async () => (await db.prepare('SELECT severity, message FROM alerts_outbox ORDER BY id').all<{ severity: string; message: string }>()).results ?? [];

describe('reading the role registry each tick', () => {
  beforeEach(async () => {
    for (const stmt of (schema as string).split(';').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean)) await db.exec(stmt);
    for (const t of ['control_events', 'multiplier_events', 'tokens', 'collector_meta', 'alerts_outbox']) await db.exec(`DELETE FROM ${t}`);
  });

  it('the history goes in without a single alert, and the record turns live at the anchor', async () => {
    const seen: any[] = [];
    const r = await readControlEvents(db, ENV, hs([{ logs: [log('RoleGranted', 7662), log('Blocked', 43543), log('Paused', 611101, null)], next_block: ANCHOR + 1 }], seen), ANCHOR, NOW);
    expect(r).toEqual({ inserted: 3, multipliers: 0, cursor: ANCHOR, live: true });
    expect(seen[0].from_block).toBe(REGISTRY_FIRST_BLOCK);
    expect(seen[0].logs).toEqual([{ address: [ROLE_REGISTRY], topics: [Object.values(CONTROL_TOPICS)] }]);
    expect(await rows()).toBe(3);
    expect(await alerts()).toEqual([]);
    expect(await meta(CONTROL_LIVE_KEY)).toBe('1');
    expect(await meta(CONTROL_CURSOR_KEY)).toBe(String(ANCHOR));
  });

  it('once live, a page of new events is one review alert naming each, with its transaction', async () => {
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }]), ANCHOR, NOW);
    const evs = [1, 2, 3].map((i) => log('Blocked', ANCHOR + 500 + i, '0x00000000000000000000000000000000000000a' + i));
    await readControlEvents(db, ENV, hs([{ logs: evs, next_block: ANCHOR + 1001 }]), ANCHOR + 1000, NOW);
    const a = await alerts();
    expect(a).toHaveLength(1);
    expect(a[0]!.severity).toBe('review');
    expect(a[0]!.message).toContain('3 new events');
    for (const e of evs) {
      expect(a[0]!.message).toContain(`0x${e.topic1!.slice(-40)}`);
      expect(a[0]!.message).toContain(e.transaction_hash);
    }
  });

  it('a partial page stores next_block - 1 and stays not live; at most three pages per call', async () => {
    const pages = Array.from({ length: CONTROL_PAGES_PER_TICK + 1 }, (_, i) => ({ logs: [], next_block: 1_000_000 * (i + 1) }));
    const r = await readControlEvents(db, ENV, hs(pages), ANCHOR, NOW);
    expect(CONTROL_PAGES_PER_TICK).toBe(3);
    expect(r).toEqual({ inserted: 0, multipliers: 0, cursor: 2_999_999, live: false });
    expect(await meta(CONTROL_LIVE_KEY)).toBeNull();
  });

  it('a 429 throws at once, without waiting: the next tick retries, the cursor and the read time stay', async () => {
    const seen: unknown[] = [];
    await expect(readControlEvents(db, ENV, hs([{ logs: [], next_block: 0, status: 429 }], seen), ANCHOR, NOW)).rejects.toBeInstanceOf(HyperSyncRateLimited);
    expect(seen).toHaveLength(1);
    expect(await meta(CONTROL_CURSOR_KEY)).toBeNull();
    expect(await meta(CONTROL_READ_AT_KEY)).toBeNull();
  });

  it('each request carries a timeout', async () => {
    const signals: unknown[] = [];
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }], [], signals), ANCHOR, NOW);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it('a successful read records when it read; a failed one keeps the last time', async () => {
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }]), ANCHOR, NOW);
    expect(await meta(CONTROL_READ_AT_KEY)).toBe(NOW);
    await expect(readControlEvents(db, ENV, hs([{ logs: [], next_block: 0, status: 500 }]), ANCHOR + 100, '2026-11-18T23:00:00.000Z')).rejects.toThrow(/HTTP 500/);
    expect(await meta(CONTROL_READ_AT_KEY)).toBe(NOW);
    // Caught up at an anchor that has not moved: nothing to read, and the record is current.
    await readControlEvents(db, ENV, hs([]), ANCHOR, '2026-11-18T23:10:00.000Z');
    expect(await meta(CONTROL_READ_AT_KEY)).toBe('2026-11-18T23:10:00.000Z');
  });

  it('without a token it reads nothing', async () => {
    const seen: unknown[] = [];
    const r = await readControlEvents(db, { ...ENV, HYPERSYNC_TOKEN: undefined }, hs([], seen), ANCHOR, NOW);
    expect(seen).toEqual([]);
    expect(r.inserted).toBe(0);
    expect(await meta(CONTROL_CURSOR_KEY)).toBeNull();
  });

  it('re-reading the same logs inserts nothing and alerts nothing', async () => {
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }]), ANCHOR, NOW);
    const b = log('Blocked', ANCHOR + 5);
    await readControlEvents(db, ENV, hs([{ logs: [b], next_block: ANCHOR + 11 }]), ANCHOR + 10, NOW);
    await db.prepare('UPDATE collector_meta SET value = ? WHERE key = ?').bind(String(ANCHOR), CONTROL_CURSOR_KEY).run();
    const r = await readControlEvents(db, ENV, hs([{ logs: [b], next_block: ANCHOR + 11 }]), ANCHOR + 10, NOW);
    expect(r.inserted).toBe(0);
    expect(await alerts()).toHaveLength(1);
  });

  it('a page whose logs come without block times is not stored and leaves the cursor', async () => {
    const f = (async () => Response.json({ data: [{ logs: [log('Blocked', 50_000)], blocks: [] }], next_block: ANCHOR + 1, archive_height: ANCHOR })) as typeof fetch;
    await expect(readControlEvents(db, ENV, f, ANCHOR, NOW)).rejects.toThrow(/block time/);
    expect(await rows()).toBe(0);
    expect(await meta(CONTROL_CURSOR_KEY)).toBeNull();
  });

  it("with registry tokens, one request asks for the role registry and the tokens' multiplier events", async () => {
    await seedSoxx();
    const seen: any[] = [];
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }], seen), ANCHOR, NOW);
    expect(seen[0].logs).toEqual([
      { address: [ROLE_REGISTRY], topics: [Object.values(CONTROL_TOPICS)] },
      { address: [SOXX], topics: [Object.values(MULTIPLIER_TOPICS)] },
    ]);
  });

  it('a multiplier log is stored with the cursor and raises no alert', async () => {
    await seedSoxx();
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }]), ANCHOR, NOW);
    const r = await readControlEvents(db, ENV, hs([{ logs: [mlog(ANCHOR + 5)], next_block: ANCHOR + 11 }]), ANCHOR + 10, NOW);
    expect(r).toEqual({ inserted: 0, multipliers: 1, cursor: ANCHOR + 10, live: true });
    expect(await multiplierRows()).toEqual([
      {
        tx_hash: '0x9120b4256309caa0ba67b4496e53cd6c08ea4168450d952525f85c79c4d2620f',
        log_index: 18,
        block: ANCHOR + 5,
        ts: new Date((1_780_000_000 + ANCHOR + 5) * 1000).toISOString(),
        token: SOXX,
        event: 'UIMultiplierUpdated',
        old: '1000450838210425960',
        new: '3001352514631277879',
        effective_at: 1793802600,
      },
    ]);
    expect(await meta(CONTROL_CURSOR_KEY)).toBe(String(ANCHOR + 10));
    expect(await alerts()).toEqual([]);
  });

  it('a failed page stores no multiplier row and leaves the cursor where the last stored page put it', async () => {
    await seedSoxx();
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }]), ANCHOR, NOW);
    const pages = [
      { logs: [mlog(ANCHOR + 5)], next_block: ANCHOR + 101 },
      { logs: [], next_block: 0, status: 429 },
    ];
    await expect(readControlEvents(db, ENV, hs(pages), ANCHOR + 1000, NOW)).rejects.toBeInstanceOf(HyperSyncRateLimited);
    expect(await multiplierRows()).toHaveLength(1);
    expect(await meta(CONTROL_CURSOR_KEY)).toBe(String(ANCHOR + 100));
    const f = (async () => Response.json({ data: [{ logs: [mlog(ANCHOR + 150)], blocks: [] }], next_block: ANCHOR + 1001, archive_height: ANCHOR })) as typeof fetch;
    await expect(readControlEvents(db, ENV, f, ANCHOR + 1000, NOW)).rejects.toThrow(/block time/);
    expect(await multiplierRows()).toHaveLength(1);
    expect(await meta(CONTROL_CURSOR_KEY)).toBe(String(ANCHOR + 100));
  });

  it('re-reading the same multiplier log stores nothing more', async () => {
    await seedSoxx();
    await readControlEvents(db, ENV, hs([{ logs: [], next_block: ANCHOR + 1 }]), ANCHOR, NOW);
    await readControlEvents(db, ENV, hs([{ logs: [mlog(ANCHOR + 5)], next_block: ANCHOR + 11 }]), ANCHOR + 10, NOW);
    await db.prepare('UPDATE collector_meta SET value = ? WHERE key = ?').bind(String(ANCHOR), CONTROL_CURSOR_KEY).run();
    const r = await readControlEvents(db, ENV, hs([{ logs: [mlog(ANCHOR + 5)], next_block: ANCHOR + 11 }]), ANCHOR + 10, NOW);
    expect(r.multipliers).toBe(0);
    expect(await multiplierRows()).toHaveLength(1);
  });
});
