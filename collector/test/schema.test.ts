import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
// @ts-ignore
import historyBackfill from '../migrations/2026-10-history-backfill.sql?raw';

describe('schema', () => {
  beforeAll(async () => {
    // Split schema by statement boundaries, filtering out empty statements
    // Each statement ends with semicolon
    const statements = (schema as string)
      .split(';')
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0)
      .map((s: string) => s.replace(/\s+/g, ' ')); // Normalize whitespace (newlines to spaces)

    // Apply each statement individually
    for (const stmt of statements) {
      await env.DB.exec(stmt);
    }
  });

  it('indexes anomalies by rule and state (the api reads unresolved R2 rows through it)', async () => {
    const idx = (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_anomalies_rule_state'").first()) as { sql: string } | null;
    expect(idx?.sql).toMatch(/ON anomalies\s*\(rule, state\)/);
  });

  it('should create tokens table', async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tokens'"
    ).first();
    expect(result).toBeDefined();
  });

  it('should create events table with UNIQUE constraint on (tx_hash, log_index)', async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='events'"
    ).first();
    expect(result).toBeDefined();
  });

  it('should enforce UNIQUE(tx_hash, log_index) constraint on events', async () => {
    // First, insert a token
    const insertTokenSql = "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0x1234567890abcdef1234567890abcdef12345678', 'TEST', 18, 'direct-mint', '[]')";
    await env.DB.exec(insertTokenSql);

    // Insert the first event
    const insertEventSql = "INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (1, 100, '0xaabbccdd', '0x1111', 0, '0x0000', '0x1111', '1000', 'transfer')";
    const insertOne = await env.DB.prepare(insertEventSql).run();
    expect(insertOne.success).toBe(true);

    // Try to insert a duplicate (same tx_hash and log_index)
    // The duplicate insert should fail due to UNIQUE constraint
    let constraintViolated = false;
    try {
      await env.DB.prepare(insertEventSql).run();
    } catch (e) {
      // Check that it's the UNIQUE constraint error
      const errorMessage = String(e);
      if (errorMessage.includes('UNIQUE constraint failed') && errorMessage.includes('tx_hash') && errorMessage.includes('log_index')) {
        constraintViolated = true;
      } else {
        throw e; // Re-throw if it's a different error
      }
    }
    expect(constraintViolated).toBe(true);
  });

  it('public_labels rejects an invalid state; label_reviews rejects an invalid decision', async () => {
    // Isolated storage resets per test, so seed the token this row references.
    await env.DB.exec(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0x1234567890abcdef1234567890abcdef12345678', 'TEST', 18, 'direct-mint', '[]')"
    );

    // A valid public_labels row (state defaults to 'draft') inserts fine.
    const insertLabelSql =
      "INSERT INTO public_labels (token_id, kind, text, created_at) VALUES (1, 'note', 'test label', '2026-09-15T00:00:00Z')";
    const insertLabel = await env.DB.prepare(insertLabelSql).run();
    expect(insertLabel.success).toBe(true);
    const labelRow = (await env.DB.prepare(
      "SELECT id FROM public_labels WHERE text = 'test label'"
    ).first()) as { id: number };
    expect(labelRow).toBeDefined();
    const labelId = labelRow.id;

    // An invalid state is rejected by the CHECK constraint.
    let stateRejected = false;
    try {
      await env.DB.prepare(
        "INSERT INTO public_labels (token_id, kind, text, state, created_at) VALUES (1, 'note', 'bad state', 'bogus', '2026-09-15T00:00:00Z')"
      ).run();
    } catch (e) {
      // Check that it's the CHECK constraint error
      const errorMessage = String(e);
      if (errorMessage.includes('CHECK constraint failed') && errorMessage.includes('state')) {
        stateRejected = true;
      } else {
        throw e; // Re-throw if it's a different error
      }
    }
    expect(stateRejected).toBe(true);

    // A valid label_reviews row (decision 'approve') referencing the label above inserts fine.
    const insertReview = await env.DB.prepare(
      `INSERT INTO label_reviews (label_id, decision, reason, decided_at) VALUES (${labelId}, 'approve', 'looks correct', '2026-09-15T00:00:00Z')`
    ).run();
    expect(insertReview.success).toBe(true);

    // An invalid decision is rejected by the CHECK constraint.
    let decisionRejected = false;
    try {
      await env.DB.prepare(
        `INSERT INTO label_reviews (label_id, decision, reason, decided_at) VALUES (${labelId}, 'bogus', 'n/a', '2026-09-15T00:00:00Z')`
      ).run();
    } catch (e) {
      // Check that it's the CHECK constraint error
      const errorMessage = String(e);
      if (errorMessage.includes('CHECK constraint failed') && errorMessage.includes('decision')) {
        decisionRejected = true;
      } else {
        throw e; // Re-throw if it's a different error
      }
    }
    expect(decisionRejected).toBe(true);
  });

  it('label_reviews accepts exactly one subject per review, and pairs resolve_incident with an incident', async () => {
    // The rule this pins is what makes the reviews table readable later: every row says what it is
    // ABOUT. A row with two subjects, or none, would leave a reader unable to tell whether a
    // decision concerned a published label, a detector signal, or an integrity incident.
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO integrity_incidents (id, token_id, opened_at, type, details) VALUES (7, 1, '2026-10-05T00:00:00Z', 'r0a_divergence', 'test')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO anomalies (id, token_id, opened_at, window_from_block, window_to_block, rule, magnitude) VALUES (3, 1, '2026-10-05T00:00:00Z', 1, 2, 'R1', '1')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO public_labels (id, token_id, kind, text, created_at) VALUES (5, 1, 'note', 'a label', '2026-10-05T00:00:00Z')"
    ).run();

    const insert = (cols: string, vals: string) =>
      env.DB.prepare(`INSERT INTO label_reviews (${cols}, reason, decided_at) VALUES (${vals}, 'because', '2026-10-05T00:00:00Z')`).run();

    // Each of the three legitimate shapes.
    await insert('incident_id, decision', "7, 'resolve_incident'");
    await insert('anomaly_id, decision', "3, 'reject'");
    await insert('label_id, decision', "5, 'approve'");

    const rejected = async (cols: string, vals: string, why: string) => {
      let threw = false;
      try {
        await insert(cols, vals);
      } catch (e) {
        threw = true;
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes('CHECK constraint failed')) throw e; // a different failure is not the one we mean
      }
      expect(threw, why).toBe(true);
    };

    await rejected('decision', "'approve'", 'a review about nothing must be refused');
    await rejected('label_id, anomaly_id, decision', "5, 3, 'approve'", 'a review about two things must be refused');
    await rejected('label_id, decision', "5, 'resolve_incident'", 'resolve_incident without an incident must be refused');
    await rejected('incident_id, decision', "7, 'approve'", 'an incident closed under a label decision must be refused');
  });

  describe('interface data layer columns and tables', () => {
    const cols = async (table: string) =>
      ((await env.DB.prepare(`PRAGMA table_info(${table})`).all()).results ?? []).map((r: { name: string }) => r.name);

    it('balance_snapshots carries the price annotation columns', async () => {
      const c = await cols('balance_snapshots');
      for (const name of ['price_answer', 'price_decimals', 'price_updated_at', 'price_paused']) expect(c).toContain(name);
    });

    it('public_token_summary carries price, history and activity columns', async () => {
      const c = await cols('public_token_summary');
      for (const name of [
        'price_answer', 'price_decimals', 'price_updated_at', 'price_paused',
        'supply_7d_ago', 'supply_30d_ago',
        'issues_24h', 'redeems_24h', 'net_supply_24h', 'issues_7d', 'redeems_7d', 'net_supply_7d',
      ]) expect(c).toContain(name);
    });

    it('tokens carries the R0 pending block column', async () => {
      expect(await cols('tokens')).toContain('r0_pending_block');
    });

    it('public_site_daily and public_weekly_reports exist', async () => {
      expect(await cols('public_site_daily')).toEqual(
        expect.arrayContaining(['day', 'total_usd', 'priced_tokens', 'measured_7d', 'grew_7d', 'shrank_7d', 'flat_7d', 'as_of_time', 'as_of_block'])
      );
      expect(await cols('public_weekly_reports')).toEqual(
        expect.arrayContaining(['week', 'json', 'closing_block', 'ledger_complete', 'frozen_at', 'supersedes'])
      );
    });
  });
  it('token_history_proof exists and rejects an unknown status', async () => {
    const cols = ((await env.DB.prepare('PRAGMA table_info(token_history_proof)').all()).results ?? []).map((r: { name: string }) => r.name);
    expect(cols).toEqual(['token_id', 'snap_block', 'net', 'total_supply', 'diff', 'status', 'checked_at']);
    await env.DB.exec(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0x1234567890abcdef1234567890abcdef12345678', 'TEST', 18, 'direct-mint', '[]')"
    );
    await expect(
      env.DB.prepare(
        "INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (1, 10, '0', '0', '0', 'suspect', 'x')"
      ).run()
    ).rejects.toThrow(/CHECK constraint failed/);
  });
  it('history_backfill has its columns and refuses an unknown state', async () => {
    const cols = ((await env.DB.prepare('PRAGMA table_info(history_backfill)').all()).results ?? []).map((r: any) => r.name);
    expect(cols).toEqual(['token_id', 'state', 'start_block', 'next_block', 'end_block', 'bucket_next', 'note', 'queued_at', 'updated_at']);
    await env.DB.exec("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (998, '0x00000000000000000000000000000000000003e6', 'VER', 18, 'unknown', '[]')");
    await env.DB.prepare("INSERT INTO history_backfill (token_id, state, queued_at, updated_at) VALUES (998, 'verifying', 'x', 'x')").run();
    await expect(
      env.DB.prepare("INSERT INTO history_backfill (token_id, state, queued_at, updated_at) VALUES (999, 'running', 'x', 'x')").run()
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  // The migration runs against production, where every token present was loaded by hand: those
  // rows must be `done`, or the first tick would queue the whole registry.
  it('the history backfill migration marks every existing token done, and replays', async () => {
    await env.DB.exec("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (701, '0x00000000000000000000000000000000000007a1', 'MIGA', 18, 'unknown', '[]')");
    await env.DB.exec("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (702, '0x00000000000000000000000000000000000007a2', 'MIGB', 18, 'unknown', '[]')");
    const run = async () => {
      for (const stmt of (historyBackfill as string).split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').split(';').map((s) => s.trim()).filter(Boolean)) {
        await env.DB.exec(stmt.replace(/\s+/g, ' '));
      }
    };
    await run();
    await run();
    const rows = ((await env.DB.prepare('SELECT token_id, state FROM history_backfill WHERE token_id IN (701, 702) ORDER BY token_id').all()).results ?? []) as any[];
    expect(rows).toEqual([{ token_id: 701, state: 'done' }, { token_id: 702, state: 'done' }]);
  });

  it('the daily series tables exist', async () => {
    const cols = async (t: string) => ((await env.DB.prepare(`PRAGMA table_info(${t})`).all()).results ?? []).map((r: any) => r.name);
    expect(await cols('chain_days')).toEqual(['day', 'block']);
    expect(await cols('token_days')).toEqual(['token_id', 'day', 'ui_multiplier', 'price_answer', 'price_decimals', 'price_paused']);
    expect(await cols('public_token_series')).toEqual(['token_id', 'json', 'built_day']);
    expect(await cols('public_site_series')).toEqual(['id', 'json', 'built_day']);
  });
});
