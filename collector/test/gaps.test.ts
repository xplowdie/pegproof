import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { assessStall, rebaseline } from '../src/gaps.js';
import type { AnchorPoint } from '../src/chain.js';

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}

const NOW = '2026-09-02T12:00:00.000Z';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  await env.DB.exec('DELETE FROM gaps');
  await env.DB.exec('DELETE FROM ticks');
  await env.DB.exec('DELETE FROM cursors');
  await env.DB.exec('DELETE FROM integrity_incidents');
  await env.DB.exec('DELETE FROM token_history_proof');
  await env.DB.exec('DELETE FROM token_days');
  await env.DB.exec('DELETE FROM public_token_series');
  await env.DB.exec('DELETE FROM tokens');
}

async function seedToken(id: number, address: string) {
  await env.DB.prepare(
    'INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, address, 'TEST', 18, 'unknown', '[]')
    .run();
}

async function seedCursor(lastBlock: number, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(lastBlock, lastBlockHash, '2026-09-01T00:00:00.000Z')
    .run();
}

async function seedTick(ok: number) {
  await env.DB.prepare('INSERT INTO ticks (ts, anchor_block, ok, note) VALUES (?, ?, ?, ?)')
    .bind('2026-09-02T00:00:00.000Z', null, ok, ok === 0 ? 'boom' : 'ok')
    .run();
}

async function gapRows() {
  return ((await env.DB.prepare('SELECT * FROM gaps ORDER BY id').all()).results ?? []) as any[];
}

async function cursorRow() {
  return (await env.DB.prepare('SELECT * FROM cursors WHERE id = 1').first()) as any;
}

async function incidentRows() {
  return ((await env.DB.prepare('SELECT * FROM integrity_incidents ORDER BY id').all()).results ?? []) as any[];
}

const CURSOR_BLOCK = 1_000_000;
const CEILING = 1_500_000;

describe('assessStall', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('no ticks recorded yet returns ok and touches nothing', async () => {
    await seedCursor(CURSOR_BLOCK, hash('cursor'));
    const anchor: AnchorPoint = { number: BigInt(CURSOR_BLOCK), hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('ok');
    expect(await gapRows()).toEqual([]);
    expect((await cursorRow()).last_block).toBe(CURSOR_BLOCK);
  });

  it('latest tick ok=1 returns ok, even if the cursor is (implausibly) far behind anchor', async () => {
    await seedCursor(CURSOR_BLOCK, hash('cursor'));
    await seedTick(0);
    await seedTick(0);
    await seedTick(1); // most recent tick succeeded — the stall is over
    const anchor: AnchorPoint = { number: BigInt(CURSOR_BLOCK + CEILING + 1), hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('ok');
    expect(await gapRows()).toEqual([]);
    expect((await cursorRow()).last_block).toBe(CURSOR_BLOCK); // untouched
  });

  it('3 consecutive failed ticks, cursor well within the ceiling of anchor -> stalled, cursor unmoved, no gap row', async () => {
    await seedCursor(CURSOR_BLOCK, hash('cursor'));
    await seedTick(0);
    await seedTick(0);
    await seedTick(0);
    const anchor: AnchorPoint = { number: BigInt(CURSOR_BLOCK + 100), hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('stalled');
    expect(await gapRows()).toEqual([]);
    const c = await cursorRow();
    expect(c.last_block).toBe(CURSOR_BLOCK);
    expect(c.last_block_hash).toBe(hash('cursor'));
  });

  it('boundary: cursor exactly 1_500_000 blocks behind anchor stays stalled (ceiling is "more than", not "at least")', async () => {
    await seedCursor(CURSOR_BLOCK, hash('cursor'));
    await seedTick(0);
    const anchor: AnchorPoint = { number: BigInt(CURSOR_BLOCK + CEILING), hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('stalled');
    expect(await gapRows()).toEqual([]);
    expect((await cursorRow()).last_block).toBe(CURSOR_BLOCK);
  });

  it('cursor 1_500_001 blocks behind anchor (just past the ceiling) -> gap-declared: gap row + cursor jump', async () => {
    await seedCursor(CURSOR_BLOCK, hash('cursor'));
    await seedTick(0);
    const anchorNumber = CURSOR_BLOCK + CEILING + 1;
    const anchor: AnchorPoint = { number: BigInt(anchorNumber), hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('gap-declared');

    const gaps = await gapRows();
    expect(gaps.length).toBe(1);
    expect(gaps[0].from_block).toBe(CURSOR_BLOCK + 1);
    expect(gaps[0].to_block).toBe(anchorNumber);
    expect(gaps[0].resolved).toBe(0);
    expect(gaps[0].reason).toBeTruthy();

    const c = await cursorRow();
    expect(c.last_block).toBe(anchorNumber);
    expect(c.last_block_hash).toBe(anchor.hash);
    expect(c.updated_at).toBe(NOW);

    // assessStall itself never writes integrity_incidents — that's rebaseline's job (caller invokes it).
    expect(await incidentRows()).toEqual([]);
  });

  it('no cursor row yet returns ok defensively (nothing to assess before ingest has ever run)', async () => {
    await seedTick(0);
    const anchor: AnchorPoint = { number: 999_999_999n, hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('ok');
    expect(await gapRows()).toEqual([]);
  });
});

describe('rebaseline', () => {
  beforeEach(async () => {
    await resetDb();
    await seedToken(1, '0x1111111111111111111111111111111111111111');
    await seedToken(2, '0x2222222222222222222222222222222222222222');
  });

  it('writes one integrity_incidents row per affected token: type=rebaseline, resolved=0, details reference the gap', async () => {
    await rebaseline(env.DB, [1, 2], { from: 1_000_001, to: 2_500_001 }, NOW);

    const incidents = await incidentRows();
    expect(incidents.length).toBe(2);
    for (const incident of incidents) {
      expect(incident.type).toBe('rebaseline');
      expect(incident.resolved).toBe(0);
      expect(incident.opened_at).toBe(NOW);
      expect(incident.details).toMatch(/1000001/);
      expect(incident.details).toMatch(/2500001/);
    }
    expect(incidents.map((i) => i.token_id).sort()).toEqual([1, 2]);
  });

  it('empty tokenIds writes nothing', async () => {
    await rebaseline(env.DB, [], { from: 1, to: 2 }, NOW);
    expect(await incidentRows()).toEqual([]);
  });

  it('end-to-end: a declared gap followed by rebaseline produces the gap row, the cursor jump, and one rebaseline incident per token', async () => {
    await seedCursor(CURSOR_BLOCK, hash('cursor'));
    await seedTick(0);
    const anchorNumber = CURSOR_BLOCK + CEILING + 1;
    const anchor: AnchorPoint = { number: BigInt(anchorNumber), hash: hash('anchor') };

    const result = await assessStall(env.DB, anchor, NOW);
    expect(result).toBe('gap-declared');

    const gaps = await gapRows();
    expect(gaps.length).toBe(1);
    const gapRef = { from: gaps[0].from_block, to: gaps[0].to_block };

    await rebaseline(env.DB, [1, 2], gapRef, NOW);

    const incidents = await incidentRows();
    expect(incidents.length).toBe(2);
    expect(incidents.every((i) => i.type === 'rebaseline' && i.resolved === 0)).toBe(true);

    const c = await cursorRow();
    expect(c.last_block).toBe(anchorNumber);
    expect(c.last_block_hash).toBe(anchor.hash);
  });
});
