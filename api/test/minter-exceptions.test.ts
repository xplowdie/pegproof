import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { MINTER_EXCEPTIONS_CAP, MINTER_EXCEPTIONS_SUBQUERY, parseMinterExceptions } from '../src/reads.js';

const db = (env as { DB: D1Database }).DB;
const TOKEN = '0x92fd6652d0b1ac9e7e1b3d35e1a4c1a9b6d7e0f1';
const TO = '0x13643B89B19245201B29D556EDDE5CF18F749C08';
const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');

async function anomaly(n: number, rule: string, state: string, explanation: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation, trigger_tx_hash, trigger_log_index)
       VALUES (1, '2026-11-02T11:31:09.589Z', ?, ?, ?, '5', ?, ?, ?, 3)`
    )
    .bind(100 + n, 100 + n, rule, state, explanation, tx(n))
    .run();
}
// all(), not first(): first() carries no meta.rows_read, so a rows-read assertion would measure nothing.
const read = async (d: D1Database = db) => (await d.prepare(`SELECT ${MINTER_EXCEPTIONS_SUBQUERY} AS j`).all<{ j: string | null }>()).results[0]!.j;

describe('R2 minter exceptions', () => {
  beforeEach(async () => {
    await applySchema(db);
    await db.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'SGOV', 18, 'treasury', '[]')").bind(TOKEN).run();
  });

  it('reads unresolved R2 mints only', async () => {
    await anomaly(1, 'R2', 'needs_review', `mint outside known emission set: to=${TO} value=5`);
    await anomaly(2, 'R2', 'confirmed', `mint outside known emission set: to=${TO} value=6`);
    await anomaly(3, 'R2', 'explained', `mint outside known emission set: to=${TO} value=7`);
    await anomaly(4, 'R2', 'needs_review', `burn outside known emission/redemption set: from=${TO} value=8`);
    await anomaly(5, 'R1', 'needs_review', `mint outside known emission set: to=${TO} value=9`);
    const { rows, capped } = parseMinterExceptions(await read());
    expect(capped).toBe(false);
    expect(rows).toEqual([
      { token: TOKEN, tx_hash: tx(1), log_index: 3, block: 101, to: TO.toLowerCase(), state: 'needs_review', opened_at: '2026-11-02T11:31:09.589Z' },
      { token: TOKEN, tx_hash: tx(2), log_index: 3, block: 102, to: TO.toLowerCase(), state: 'confirmed', opened_at: '2026-11-02T11:31:09.589Z' },
    ]);
  });

  it(`stops at ${MINTER_EXCEPTIONS_CAP} and says so`, async () => {
    await db.batch(
      Array.from({ length: MINTER_EXCEPTIONS_CAP + 5 }, (_, i) =>
        db
          .prepare(
            `INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation, trigger_tx_hash, trigger_log_index)
             VALUES (1, 'x', ?, ?, 'R2', '1', 'needs_review', 'mint outside known emission set: to=0x00000000000000000000000000000000000000aa value=1', ?, 0)`
          )
          .bind(i, i, tx(1000 + i))
      )
    );
    const { rows, capped } = parseMinterExceptions(await read());
    expect(rows).toHaveLength(MINTER_EXCEPTIONS_CAP);
    expect(capped).toBe(true);
  });

  it('reads through the (rule, state) index, not the whole table', async () => {
    await db.batch(
      Array.from({ length: 1000 }, (_, i) =>
        db
          .prepare(
            `INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation, trigger_tx_hash, trigger_log_index)
             VALUES (1, 'x', ?, ?, 'R2', '1', 'explained', 'mint outside known emission set: to=0x00000000000000000000000000000000000000aa value=1', ?, 0)`
          )
          .bind(i, i, tx(5000 + i))
      )
    );
    await anomaly(1, 'R2', 'needs_review', `mint outside known emission set: to=${TO} value=5`);
    const { proxy, counts } = budgetDb(db);
    expect(parseMinterExceptions(await read(proxy)).rows).toHaveLength(1);
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThan(20);
  });

  it('in a flood, rows read stay near the cap, not the size of the flood', async () => {
    const states = ['detected', 'needs_review', 'confirmed'];
    await db.batch(
      Array.from({ length: 1500 }, (_, i) =>
        db
          .prepare(
            `INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation, trigger_tx_hash, trigger_log_index)
             VALUES (1, 'x', ?, ?, 'R2', '1', ?, 'mint outside known emission set: to=0x00000000000000000000000000000000000000aa value=1', ?, 0)`
          )
          .bind(i, i, states[i % 3], tx(9000 + i))
      )
    );
    const { proxy, counts } = budgetDb(db);
    const { rows, capped } = parseMinterExceptions(await read(proxy));
    expect(capped).toBe(true);
    expect(rows).toHaveLength(MINTER_EXCEPTIONS_CAP);
    expect(counts.rowsRead).toBeLessThan(4 * (MINTER_EXCEPTIONS_CAP + 1));
  });

  it('no table rows → empty', () => {
    expect(parseMinterExceptions(null)).toEqual({ rows: [], capped: false });
    expect(parseMinterExceptions('[]')).toEqual({ rows: [], capped: false });
  });
});
