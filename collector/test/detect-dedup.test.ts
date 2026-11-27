import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runRules, type RuleEventInput, type RuleTokenMeta } from '../src/detect-rules.js';

// Local copies of detect-rules.test.ts's seed helpers (not exported there).

const TOKEN_ID = 1;
const TREASURY = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const USER_A = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const USER_B = '0xcccccccccccccccccccccccccccccccccccccccc';
const NOW = '2026-09-02T12:00:00.000Z';

const TOKEN = (tons: number) => (BigInt(tons) * 10n ** 18n).toString();

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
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
  await env.DB.exec('DELETE FROM anomalies');
  await env.DB.exec('DELETE FROM integrity_incidents');
  await env.DB.exec('DELETE FROM events');
  await env.DB.exec('DELETE FROM balance_snapshots');
  await env.DB.exec('DELETE FROM token_history_proof');
  await env.DB.exec('DELETE FROM token_days');
  await env.DB.exec('DELETE FROM public_token_series');
  await env.DB.exec('DELETE FROM tokens');
}

async function seedToken(id: number, address: string, treasuries: readonly string[] = [TREASURY]) {
  await env.DB.prepare(
    'INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, address, 'TEST', 18, treasuries.length > 0 ? 'treasury' : 'unknown', JSON.stringify(treasuries))
    .run();
}

let eventLogIndex = 0;

interface EventSeed {
  block: number;
  from: string;
  to: string;
  value: string;
  kind: string;
  txHash?: string;
}

/** Seeds an `events` row and returns the matching RuleEventInput. `txHash` is overridable so a test can
 * seed the same tx twice (a fresh log_index per pass, since UNIQUE(tx_hash, log_index) holds). */
async function seedEvents(tokenId: number, seeds: EventSeed[]): Promise<RuleEventInput[]> {
  const inputs: RuleEventInput[] = [];
  const statements: D1PreparedStatement[] = [];
  for (const e of seeds) {
    eventLogIndex += 1;
    const txHash = e.txHash ?? hash(`tx${eventLogIndex}`);
    const blockHash = hash(`block${e.block}`);
    const from = e.from.toLowerCase();
    const to = e.to.toLowerCase();
    statements.push(
      env.DB.prepare(
        `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(tokenId, e.block, blockHash, txHash, eventLogIndex, from, to, e.value, e.kind)
    );
    inputs.push({
      token_id: tokenId,
      block: e.block,
      block_hash: blockHash,
      tx_hash: txHash,
      log_index: eventLogIndex,
      from_addr: from,
      to_addr: to,
      value: e.value,
      kind: e.kind,
    });
  }
  await env.DB.batch(statements);
  return inputs;
}

async function seedEvent(tokenId: number, e: EventSeed): Promise<RuleEventInput> {
  return (await seedEvents(tokenId, [e]))[0];
}

async function anomalyRows() {
  return ((await env.DB.prepare('SELECT * FROM anomalies ORDER BY id').all()).results ?? []) as any[];
}

function meta(overrides: Partial<RuleTokenMeta> = {}): RuleTokenMeta {
  return { decimals: 18, emission: 'treasury', treasuries: [TREASURY], ...overrides };
}

describe('anomaly dedup on reprocessing (R1/R2/R3)', () => {
  beforeEach(async () => {
    await resetDb();
    eventLogIndex = 0;
    await seedToken(TOKEN_ID, '0x1111111111111111111111111111111111111111', [TREASURY]);
  });

  // R2: same event (mint outside known sets) processed TWICE (crash-reprocess) => one row.
  it('R2 reprocessing the identical event does not duplicate the anomaly', async () => {
    // Two filler events push the shared log_index counter to 2, so the mint lands at log_index 3.
    await seedEvent(TOKEN_ID, { block: 98, from: TREASURY, to: USER_B, value: TOKEN(1), kind: 'transfer' });
    await seedEvent(TOKEN_ID, { block: 99, from: TREASURY, to: USER_B, value: TOKEN(1), kind: 'transfer' });
    const mintOutside = await seedEvent(TOKEN_ID, {
      block: 100,
      from: '0x0000000000000000000000000000000000000000',
      to: USER_A,
      value: TOKEN(5),
      kind: 'mint',
      txHash: hash('aa'),
    });
    expect(mintOutside.log_index).toBe(3);

    const drafts1 = await runRules(env.DB, TOKEN_ID, [mintOutside], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
    expect(drafts1.filter((d) => d.rule === 'R2')).toHaveLength(1);

    // Reprocess the same event: a crash-window reprocess of a dirty range re-derives the same draft.
    const drafts2 = await runRules(env.DB, TOKEN_ID, [mintOutside], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
    expect(drafts2.filter((d) => d.rule === 'R2')).toHaveLength(0);

    const rows = await anomalyRows();
    const r2Rows = rows.filter((r) => r.rule === 'R2');
    expect(r2Rows).toHaveLength(1);
    expect(r2Rows[0].trigger_tx_hash).toBe(mintOutside.tx_hash);
    expect(r2Rows[0].trigger_log_index).toBe(mintOutside.log_index);
  });

  it('R1 reprocessing does not duplicate; a second, larger outlier still flags', async () => {
    // Mature history: 50 values excluding the candidate, mean=10 std=1, max=11 (R1_HISTORY_MIN_N=50).
    // One batch for all 50 rows: 50 sequential INSERTs exceeded the test timeout under load.
    await seedEvents(TOKEN_ID, [
      ...Array.from({ length: 25 }, (_, i) => ({ block: 1000 + i, from: TREASURY, to: USER_A, value: TOKEN(9), kind: 'issue' })),
      ...Array.from({ length: 25 }, (_, i) => ({ block: 1100 + i, from: TREASURY, to: USER_A, value: TOKEN(11), kind: 'issue' })),
    ]);

    // Outlier tx A: clears the R1_FLOOR_MULTIPLIER(3)x11=33-token floor, and z=(40-10)/1=30 > 3 -> flags.
    const outlierA = await seedEvent(TOKEN_ID, { block: 1300, from: TREASURY, to: USER_A, value: TOKEN(40), kind: 'issue' });

    const drafts1 = await runRules(env.DB, TOKEN_ID, [outlierA], null, meta({ treasuries: [] }), NOW);
    expect(drafts1.filter((d) => d.rule === 'R1')).toHaveLength(1);

    // Reprocess the IDENTICAL event (same tx_hash/log_index) — must not duplicate.
    const drafts2 = await runRules(env.DB, TOKEN_ID, [outlierA], null, meta({ treasuries: [] }), NOW);
    expect(drafts2.filter((d) => d.rule === 'R1')).toHaveLength(0);

    let rows = await anomalyRows();
    expect(rows.filter((r) => r.rule === 'R1')).toHaveLength(1);

    // A second, different outlier (tx B) must still flag: dedup keys on the triggering event, not on
    // magnitude. outlierB is well above 3x outlierA (120 tokens) because outlierA is already part of
    // the history by now, and anything <= 3x the history max is routine (R1_FLOOR_MULTIPLIER).
    const outlierB = await seedEvent(TOKEN_ID, { block: 1301, from: TREASURY, to: USER_A, value: TOKEN(150), kind: 'issue' });
    const drafts3 = await runRules(env.DB, TOKEN_ID, [outlierB], null, meta({ treasuries: [] }), NOW);
    expect(drafts3.filter((d) => d.rule === 'R1')).toHaveLength(1);

    rows = await anomalyRows();
    const r1Rows = rows.filter((r) => r.rule === 'R1');
    expect(r1Rows).toHaveLength(2);
    expect(r1Rows[0].trigger_tx_hash).toBe(outlierA.tx_hash);
    expect(r1Rows[0].trigger_log_index).toBe(outlierA.log_index);
    expect(r1Rows[1].trigger_tx_hash).toBe(outlierB.tx_hash);
    expect(r1Rows[1].trigger_log_index).toBe(outlierB.log_index);
  });

  it('R3 reprocessing does not duplicate', async () => {
    const outflow = await seedEvent(TOKEN_ID, { block: 100, from: TREASURY, to: USER_B, value: TOKEN(20), kind: 'issue' });

    const drafts1 = await runRules(env.DB, TOKEN_ID, [outflow], null, meta(), NOW);
    expect(drafts1.filter((d) => d.rule === 'R3')).toHaveLength(1);

    // Reprocess the IDENTICAL event — same tx_hash/log_index, same never-seen address.
    const drafts2 = await runRules(env.DB, TOKEN_ID, [outflow], null, meta(), NOW);
    expect(drafts2.filter((d) => d.rule === 'R3')).toHaveLength(0);

    const rows = await anomalyRows();
    const r3Rows = rows.filter((r) => r.rule === 'R3');
    expect(r3Rows).toHaveLength(1);
    expect(r3Rows[0].trigger_tx_hash).toBe(outflow.tx_hash);
    expect(r3Rows[0].trigger_log_index).toBe(outflow.log_index);
  });
});
