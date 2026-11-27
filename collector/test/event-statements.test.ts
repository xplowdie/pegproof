import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { TRANSFER_TOPIC, eventStatements, type RawLog, type TokenByAddr } from '../src/ingest.js';

// The event half of writeChunk, shared with the history backfill: whatever writes a chunk of
// tracked-token logs must dedupe, skip what it does not track, refuse a malformed Transfer and
// classify exactly as live ingest does.
const TOKEN = '0x00000000000000000000000000000000000000aa';
const TREASURY = '0x00000000000000000000000000000000000000bb';
const topic = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const log = (over: Partial<RawLog> = {}): RawLog => ({
  address: TOKEN,
  blockHash: '0x' + '1'.repeat(64),
  blockNumber: '0x64',
  data: '0x' + (5n).toString(16).padStart(64, '0'),
  logIndex: '0x0',
  topics: [TRANSFER_TOPIC, topic('0x' + '0'.repeat(40)), topic(TREASURY)],
  transactionHash: '0x' + '2'.repeat(64),
  ...over,
});

describe('eventStatements', () => {
  beforeEach(async () => {
    for (const s of (schema as string).split(';').map((x) => x.trim()).filter(Boolean)) await env.DB.exec(s.replace(/\s+/g, ' '));
    await env.DB.exec(`INSERT OR IGNORE INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '${TOKEN}', 'TKN', 18, 'unknown', '[]')`);
  });

  const byAddr: TokenByAddr = new Map([[TOKEN, { id: 1, treasuries: [TREASURY] }]]);

  it('dedupes, skips untracked addresses and classifies like live ingest', async () => {
    const untracked = log({ address: '0x00000000000000000000000000000000000000cc', logIndex: '0x1' });
    const { statements, touchedTokenIds } = eventStatements(env.DB, byAddr, [log(), log(), untracked]);
    expect(statements).toHaveLength(1);
    expect([...touchedTokenIds]).toEqual([1]);
    await env.DB.batch(statements);
    const rows = ((await env.DB.prepare('SELECT token_id, block, kind, value FROM events').all()).results ?? []) as any[];
    expect(rows).toEqual([{ token_id: 1, block: 100, kind: 'mint', value: '5' }]);
  });

  it('refuses a malformed Transfer of a tracked token', () => {
    expect(() => eventStatements(env.DB, byAddr, [log({ data: '0x' })])).toThrow(/malformed Transfer log/);
  });
});
