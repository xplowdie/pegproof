import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { composeTickAlerts } from '../src/index.js';

/**
 * composeTickAlerts (index.ts) coalescing rules: (a) an incident already resolved=1 at read time is
 * never alerted; (b) at most one alert per (type, token) per rolling hour (ALERT_DEDUPE_WINDOW_MS),
 * checked against every alerts_outbox row in the window whatever its delivered status; (d) a
 * collector_error is alerted only once it has stayed open 75 minutes. Tests seed
 * incidents/anomalies/outbox rows directly and call composeTickAlerts(db, nowIso).
 */

const NOW = '2026-09-02T12:00:00.000Z';
const PREV_TICK = '2026-09-02T11:50:00.000Z';
/** 75 minutes before NOW: a collector_error opened then has had its hourly read again. */
const OPEN_75_MIN = '2026-09-02T10:45:00.000Z';
const STILL_OPEN = ', still open after 75 minutes';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  await env.DB.exec('DELETE FROM integrity_incidents');
  await env.DB.exec('DELETE FROM anomalies');
  await env.DB.exec('DELETE FROM alerts_outbox');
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

async function seedIncident(tokenId: number | null, openedAt: string, type: string, details: string, resolved = 0) {
  await env.DB.prepare(
    'INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(tokenId, openedAt, type, details, resolved)
    .run();
}

async function seedAnomaly(tokenId: number, openedAt: string, rule: string, explanation: string, state = 'needs_review') {
  await env.DB.prepare(
    "INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation) VALUES (?, ?, 1, 2, ?, '0', ?, ?)"
  )
    .bind(tokenId, openedAt, rule, state, explanation)
    .run();
}

async function seedAlertRow(ts: string, alertType: string, tokenId: number | null, delivered = 0) {
  await env.DB.prepare(
    "INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, 'incident', 'preexisting', ?, ?, ?)"
  )
    .bind(ts, delivered, alertType, tokenId)
    .run();
}

async function outboxRows() {
  return ((await env.DB.prepare('SELECT * FROM alerts_outbox ORDER BY id').all()).results ?? []) as any[];
}

function addr(i: number): string {
  return `0x${i.toString(16).padStart(2, '0')}${'3'.repeat(38)}`;
}

describe('composeTickAlerts', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a new unresolved incident is alerted with the right message, alert_type and token_id', async () => {
    await seedToken(1, addr(1));
    await seedIncident(1, NOW, 'r0b_divergence', 'boom-9f3a', 0);

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result).toEqual({ incidentsOpened: 1, incidentAlertsQueued: 1, reviewAlertsQueued: 0, infoAlertsQueued: 0 });

    const rows = await outboxRows();
    expect(rows.length).toBe(1);
    expect(rows[0].severity).toBe('incident');
    expect(rows[0].message).toBe('unexplained integrity incident (r0b_divergence) on token 1 (TEST): boom-9f3a');
    expect(rows[0].alert_type).toBe('r0b_divergence');
    expect(rows[0].token_id).toBe(1);
    expect(rows[0].delivered).toBe(0);
  });

  it('a chain-wide incident is alerted with "chain-wide" scope text and NULL token_id', async () => {
    await seedIncident(null, NOW, 'rebaseline', 'gap from_block=1 to_block=2', 0);

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result.incidentAlertsQueued).toBe(1);

    const rows = await outboxRows();
    expect(rows[0].message).toMatch(/unexplained integrity incident \(rebaseline\) on chain-wide:/);
    expect(rows[0].token_id).toBeNull();
  });

  it('a needs_review anomaly is alerted, keyed by rule/token_id', async () => {
    await seedToken(1, addr(1));
    await seedAnomaly(1, NOW, 'R2', 'mint outside known treasuries: to=0xabc value=5');

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result).toEqual({ incidentsOpened: 0, incidentAlertsQueued: 0, reviewAlertsQueued: 1, infoAlertsQueued: 0 });

    const rows = await outboxRows();
    expect(rows[0].severity).toBe('review');
    expect(rows[0].message).toMatch(/unexplained anomaly \(rule R2\) needs review on token 1:/);
    expect(rows[0].alert_type).toBe('R2');
    expect(rows[0].token_id).toBe(1);
  });

  it('R1 and R3 anomalies, written as detected, go out as info alerts', async () => {
    await seedToken(1, addr(1));
    await seedAnomaly(1, NOW, 'R1', 'issue far above history', 'detected');
    await seedAnomaly(1, NOW, 'R3', 'outflow to a new address', 'detected');

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result.reviewAlertsQueued).toBe(0);
    expect(result.infoAlertsQueued).toBe(2);
    const rows = await outboxRows();
    expect(rows.map((r) => [r.severity, r.alert_type, r.token_id])).toEqual([['info', 'R1', 1], ['info', 'R3', 1]]);
    expect(rows[0].message).toBe('anomaly (rule R1) on token 1: issue far above history');
  });

  it('an info alert is deduplicated per rule and token like the others', async () => {
    await seedToken(1, addr(1));
    await seedAlertRow('2026-09-02T11:30:00.000Z', 'R1', 1);
    await seedAnomaly(1, NOW, 'R1', 'issue far above history', 'detected');

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result.infoAlertsQueued).toBe(0);
  });

  it('any other rule or state outside needs_review is never alerted', async () => {
    await seedToken(1, addr(1));
    await seedAnomaly(1, NOW, 'R2', 'irrelevant', 'detected');
    await seedAnomaly(1, NOW, 'R1', 'irrelevant', 'auto_explained');

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result.reviewAlertsQueued + result.infoAlertsQueued).toBe(0);
    expect(await outboxRows()).toEqual([]);
  });

  describe('rule (a): same-tick auto-resolved incidents are never alerted', () => {
    it('an incident opened this tick but already resolved by read time is not alerted', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, NOW, 'collector_error', 'transient, already fixed', 1); // resolved=1

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result).toEqual({ incidentsOpened: 0, incidentAlertsQueued: 0, reviewAlertsQueued: 0, infoAlertsQueued: 0 });
      expect(await outboxRows()).toEqual([]);
    });

    it('with one resolved and one unresolved incident, only the unresolved one alerts', async () => {
      await seedToken(1, addr(1));
      await seedToken(2, addr(2));
      await seedIncident(1, NOW, 'r0b_divergence', 'already fixed', 1);
      await seedIncident(2, NOW, 'r0b_divergence', 'still broken', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result).toEqual({ incidentsOpened: 1, incidentAlertsQueued: 1, reviewAlertsQueued: 0, infoAlertsQueued: 0 });

      const rows = await outboxRows();
      expect(rows.length).toBe(1);
      expect(rows[0].token_id).toBe(2);
    });

    it('an integrity incident opened in a prior tick is unaffected by this scope', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, '2026-09-02T11:00:00.000Z', 'r0b_divergence', 'from an earlier tick', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentsOpened).toBe(0); // opened_at scope excludes it entirely
      expect(await outboxRows()).toEqual([]);
    });
  });

  describe('rule (b): at most one alert per (type, token) per rolling hour', () => {
    it('an existing undelivered alert for the same (type, token) within the hour suppresses a new one', async () => {
      await seedToken(1, addr(1));
      await seedAlertRow('2026-09-02T11:50:00.000Z', 'r0b_divergence', 1, 0); // 10 min before NOW, undelivered
      await seedIncident(1, NOW, 'r0b_divergence', 'genuinely new occurrence', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentsOpened).toBe(1); // rule (a) doesn't suppress it — it's genuinely unresolved
      expect(result.incidentAlertsQueued).toBe(0); // rule (b) suppresses the ALERT specifically

      const rows = await outboxRows();
      expect(rows.length).toBe(1); // only the pre-existing row — nothing new queued
      expect(rows[0].message).toBe('preexisting');
    });

    it('an existing delivered alert for the same (type, token) still suppresses a new one', async () => {
      // The dedupe window is about time, not delivery: a delivered alert still means a human was told,
      // and scoping to `delivered = 0` let the flood return once Telegram creds exist.
      await seedToken(1, addr(1));
      await seedAlertRow('2026-09-02T11:50:00.000Z', 'r0b_divergence', 1, 1); // delivered=1
      await seedIncident(1, NOW, 'r0b_divergence', 'new occurrence', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(0);
      expect((await outboxRows()).length).toBe(1); // only the pre-existing (now-delivered) row
    });

    it('an undelivered alert outside the 1-hour window does not suppress a new one', async () => {
      await seedToken(1, addr(1));
      await seedAlertRow('2026-09-02T10:59:59.000Z', 'r0b_divergence', 1, 0); // just over 1h before NOW
      await seedIncident(1, NOW, 'r0b_divergence', 'new occurrence', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(1);
      expect((await outboxRows()).length).toBe(2);
    });

    it('boundary: an undelivered alert exactly 1 hour old still suppresses', async () => {
      await seedToken(1, addr(1));
      await seedAlertRow('2026-09-02T11:00:00.000Z', 'r0b_divergence', 1, 0); // exactly 1h before NOW
      await seedIncident(1, NOW, 'r0b_divergence', 'new occurrence', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(0);
      expect((await outboxRows()).length).toBe(1);
    });

    it('a different token with the same alert type is not suppressed', async () => {
      await seedToken(1, addr(1));
      await seedToken(2, addr(2));
      await seedAlertRow('2026-09-02T11:50:00.000Z', 'r0b_divergence', 1, 0);
      await seedIncident(2, NOW, 'r0b_divergence', 'different token entirely', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(1);
      const rows = await outboxRows();
      expect(rows.find((r) => r.token_id === 2)).toBeDefined();
    });

    it('a different type on the same token is not suppressed', async () => {
      await seedToken(1, addr(1));
      await seedAlertRow('2026-09-02T11:50:00.000Z', 'r0b_divergence', 1, 0);
      await seedIncident(1, NOW, 'rebaseline', 'a different incident type on the same token', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(1);
    });

    it('the review (anomaly) alert path is deduped the same way, keyed by (rule, token_id)', async () => {
      await seedToken(1, addr(1));
      await seedAlertRow('2026-09-02T11:50:00.000Z', 'R2', 1, 0);
      await seedAnomaly(1, NOW, 'R2', 'mint outside known treasuries again');

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.reviewAlertsQueued).toBe(0);
      expect((await outboxRows()).length).toBe(1); // only the pre-existing row
    });

    it('a chain-wide alert dedupes against another chain-wide alert of the same type', async () => {
      await seedAlertRow('2026-09-02T11:50:00.000Z', 'rebaseline', null, 0);
      await seedIncident(null, NOW, 'rebaseline', 'another gap-declare, same hour', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(0);
      expect((await outboxRows()).length).toBe(1);
    });
  });

  it('incidents at or below the mass threshold queue individually in one batch, each with its own alert_type and token_id', async () => {
    const N = 10; // == MASS_INCIDENT_ALERT_THRESHOLD — the boundary itself must NOT coalesce (only strictly more than it does)
    for (let i = 1; i <= N; i++) {
      await seedToken(i, addr(i));
      await seedIncident(i, NOW, 'rebaseline', `gap-declare rebaseline for token ${i}`, 0);
    }

    const result = await composeTickAlerts(env.DB, NOW);
    expect(result).toEqual({ incidentsOpened: N, incidentAlertsQueued: N, reviewAlertsQueued: 0, infoAlertsQueued: 0 });

    const rows = await outboxRows();
    expect(rows.length).toBe(N);
    const tokenIds = rows.map((r) => r.token_id).sort((a, b) => a - b);
    expect(tokenIds).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  });

  describe('rule (c): more than MASS_INCIDENT_ALERT_THRESHOLD same-type incidents in one tick collapse to one summary alert', () => {
    it('a mass rebaseline (N > threshold) queues one chain-wide summary alert, not N', async () => {
      const N = 20;
      for (let i = 1; i <= N; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, NOW, 'rebaseline', `registry treasury address set changed (ticker=TOK${i})`, 0);
      }

      const result = await composeTickAlerts(env.DB, NOW);
      // incidentsOpened still counts every incident row (the audit trail is not coalesced); only one alert is queued.
      expect(result).toEqual({ incidentsOpened: N, incidentAlertsQueued: 1, reviewAlertsQueued: 0, infoAlertsQueued: 0 });

      const rows = await outboxRows();
      expect(rows.length).toBe(1);
      expect(rows[0].message).toBe('rebaseline on 20 tokens: registry change');
      expect(rows[0].alert_type).toBe('rebaseline');
      expect(rows[0].token_id).toBeNull(); // chain-wide summary, not scoped to any one token
    });

    it('the summary names the real cause of the burst, never a registry change by default', async () => {
      const N = 12;
      for (let i = 1; i <= N; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, NOW, 'rebaseline', 'gap from_block=100 to_block=200', 0);
      }
      for (let i = 101; i <= 100 + N; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, OPEN_75_MIN, 'collector_error', 'snapshot read failed: 429', 0); // still open 75 min later
      }
      for (let i = 201; i <= 200 + N; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, NOW, 'r0a_divergence', 'treasury delta mismatch', 0);
      }

      await composeTickAlerts(env.DB, NOW);
      const byType = new Map((await outboxRows()).map((r) => [r.alert_type, r.message]));
      expect(byType.get('rebaseline')).toBe('rebaseline on 12 tokens: declared ledger gap');
      expect(byType.get('collector_error')).toBe(`collector read failed (collector_error) on 12 tokens${STILL_OPEN}`);
      expect(byType.get('r0a_divergence')).toBe('unexplained integrity incident (r0a_divergence) on 12 tokens');
    });

    it('coalescing is per type: a rebaseline burst does not swallow a small collector_error alert', async () => {
      const N = 15;
      for (let i = 1; i <= N; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, NOW, 'rebaseline', `registry change token ${i}`, 0);
      }
      await seedToken(100, addr(100));
      await seedIncident(100, OPEN_75_MIN, 'collector_error', 'transient RPC failure', 0); // still open 75 min later

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentsOpened).toBe(N);
      expect(result.incidentAlertsQueued).toBe(2); // 1 rebaseline summary + 1 individual collector_error

      const rows = await outboxRows();
      expect(rows.length).toBe(2);
      expect(rows.some((r) => r.alert_type === 'rebaseline' && r.token_id === null)).toBe(true);
      expect(rows.some((r) => r.alert_type === 'collector_error' && r.token_id === 100)).toBe(true);
    });

    it('the summary alert respects the (type, null token) dedupe window: a second mass event within the hour does not re-alert', async () => {
      await seedAlertRow(NOW, 'rebaseline', null); // a summary alert already queued this same window
      const N = 12;
      for (let i = 1; i <= N; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, NOW, 'rebaseline', `registry change token ${i}`, 0);
      }

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(0); // deduped against the pre-existing chain-wide key
      expect(await outboxRows()).toHaveLength(1); // still just the pre-seeded row — nothing new added
    });
  });

  describe('R2 anomalies naming one address collapse to one alert per address', () => {
    const NEW = '0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616';
    const OTHER = '0x1111111111111111111111111111111111111111';
    const seedAt = (tokenId: number, block: number, explanation: string) =>
      env.DB.prepare(
        "INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation) VALUES (?, ?, ?, ?, 'R2', '0', 'needs_review', ?)"
      ).bind(tokenId, NOW, block, block, explanation).run();

    beforeEach(async () => {
      for (const i of [1, 2, 3]) await seedToken(i, addr(i));
    });

    it('three mints to the new emission address on two tokens are one alert, with counts, the address and the first block', async () => {
      await seedAt(1, 300, `mint outside known emission set: to=${NEW} value=1`);
      await seedAt(1, 200, `mint outside known emission set: to=${NEW} value=2`);
      await seedAt(2, 250, `mint outside known emission set: to=${NEW} value=3`);
      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.reviewAlertsQueued).toBe(1);
      const rows = await outboxRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].alert_type).toBe(`R2:${NEW}`);
      expect(rows[0].token_id).toBeNull();
      expect(rows[0].message).toBe(
        `unexplained anomalies (rule R2) need review: 3 mints outside the known emission set went to ${NEW}, on 2 tokens this tick, the first at block 200. ` +
          'One address across tokens may be a new issuer address: check who mints to it before adding it to the registry.'
      );
    });

    it('each address is its own group; a lone R2 and other rules keep the per-token alert', async () => {
      await seedAt(1, 10, `mint outside known emission set: to=${NEW} value=1`);
      await seedAt(2, 11, `mint outside known emission set: to=${NEW} value=1`);
      await seedAt(1, 12, `burn outside known emission/redemption set: from=${OTHER} value=1`);
      await seedAt(3, 13, `burn outside known emission/redemption set: from=${OTHER} value=1`);
      await seedAt(3, 14, `mint outside known emission set: to=${addr(9)} value=1`);
      await seedAnomaly(2, NOW, 'R3', 'outflow to a new address');
      await composeTickAlerts(env.DB, NOW);
      const rows = await outboxRows();
      expect(rows.map((r) => [r.alert_type, r.token_id]).sort()).toEqual(
        [[`R2:${NEW}`, null], [`R2:${OTHER}`, null], ['R2', 3], ['R3', 2]].sort()
      );
      expect(rows.find((r) => r.alert_type === `R2:${OTHER}`).message).toContain('2 burns outside the known emission/redemption set came from');
    });

    it('a group alert is deduped per address for an hour', async () => {
      await seedAlertRow('2026-09-02T11:30:00.000Z', `R2:${NEW}`, null);
      await seedAt(1, 10, `mint outside known emission set: to=${NEW} value=1`);
      await seedAt(2, 11, `mint outside known emission set: to=${NEW} value=1`);
      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.reviewAlertsQueued).toBe(0);
      expect(await outboxRows()).toHaveLength(1);
    });
  });

  it('an incident whose details exceed the Telegram limit is queued cut, keeping the start', async () => {
    await seedToken(1, addr(1));
    await seedIncident(1, OPEN_75_MIN, 'collector_error', 'The request took too long to respond. ' + 'x'.repeat(6000), 0);
    await composeTickAlerts(env.DB, NOW);
    const [row] = await outboxRows();
    expect(row.message.length).toBeLessThanOrEqual(3500);
    expect(row.message.startsWith(`collector read failed (collector_error) on token 1 (TEST)${STILL_OPEN}: The request took too long to respond.`)).toBe(true);
    expect(row.message).toMatch(/ … \[cut from \d+ characters\]$/);
  });

  // Production, 11-08..11-17: every collector_error resolved at the token's next read, 13 s (the
  // relay's tick) to 60 min (the next hourly slot: reads rotate across ticks) after it opened.
  describe('rule (d): a collector_error is alerted only once it has stayed open 75 minutes', () => {
    it('opened this tick: counted as opened, not alerted', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, NOW, 'collector_error', 'The request took too long to respond.', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result).toEqual({ incidentsOpened: 1, incidentAlertsQueued: 0, reviewAlertsQueued: 0, infoAlertsQueued: 0 });
      expect(await outboxRows()).toEqual([]);
    });

    it('still open 13 s, 10 min or 74 min later: not alerted (its hourly read may not have come yet)', async () => {
      await seedToken(1, addr(1));
      await seedToken(2, addr(2));
      await seedToken(3, addr(3));
      await seedIncident(1, '2026-09-02T11:59:47.000Z', 'collector_error', 'relay tick 13 s later', 0);
      await seedIncident(2, PREV_TICK, 'collector_error', 'one cron tick later', 0);
      await seedIncident(3, '2026-09-02T10:46:00.000Z', 'collector_error', '74 minutes', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(0);
      expect(await outboxRows()).toEqual([]);
    });

    it('still open 75 minutes later: alerted once, saying so, with the ticker', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, OPEN_75_MIN, 'collector_error', 'boom-9f3a', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result).toEqual({ incidentsOpened: 0, incidentAlertsQueued: 1, reviewAlertsQueued: 0, infoAlertsQueued: 0 });
      const rows = await outboxRows();
      expect(rows.length).toBe(1);
      expect(rows[0].severity).toBe('incident');
      // pegproof's own read failing, not an integrity incident; the ticker is named.
      expect(rows[0].message).toBe(`collector read failed (collector_error) on token 1 (TEST)${STILL_OPEN}: boom-9f3a`);
      expect(rows[0].alert_type).toBe('collector_error');
      expect(rows[0].token_id).toBe(1);
    });

    it('resolved by a later read: never alerted', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, OPEN_75_MIN, 'collector_error', 'transient', 1);

      await composeTickAlerts(env.DB, NOW);
      expect(await outboxRows()).toEqual([]);
    });

    it('a failure that lasts hours is alerted once per incident, not every hour', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, '2026-09-02T08:00:00.000Z', 'collector_error', 'still failing', 0);
      await seedAlertRow('2026-09-02T09:20:00.000Z', 'collector_error', 1, 1); // its alert, 80 min after it opened

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(0);
      expect((await outboxRows()).length).toBe(1);
    });

    it('an alert from an earlier incident on the same token does not hide a new one', async () => {
      await seedToken(1, addr(1));
      await seedIncident(1, '2026-09-02T07:00:00.000Z', 'collector_error', 'old one', 1);
      await seedAlertRow('2026-09-02T08:15:00.000Z', 'collector_error', 1, 1);
      await seedIncident(1, OPEN_75_MIN, 'collector_error', 'new one', 0);

      const result = await composeTickAlerts(env.DB, NOW);
      expect(result.incidentAlertsQueued).toBe(1);
      expect((await outboxRows()).at(-1).message).toContain('new one');
    });

    it('a burst alerted as one summary is not alerted again, as a summary or token by token, while it drains', async () => {
      for (let i = 1; i <= 12; i++) {
        await seedToken(i, addr(i));
        await seedIncident(i, OPEN_75_MIN, 'collector_error', 'HTTP request failed.', 0);
      }
      expect((await composeTickAlerts(env.DB, NOW)).incidentAlertsQueued).toBe(1);
      const summary = (await outboxRows())[0];
      expect(summary.token_id).toBeNull();

      // 70 minutes on: all 12 still open, past the summary's one-hour dedupe window.
      expect((await composeTickAlerts(env.DB, '2026-09-02T13:10:00.000Z')).incidentAlertsQueued).toBe(0);
      // 9 resolve; 3 left, under the mass threshold: no per-token alerts either.
      await env.DB.exec('UPDATE integrity_incidents SET resolved = 1 WHERE token_id <= 9');
      expect((await composeTickAlerts(env.DB, '2026-09-02T13:20:00.000Z')).incidentAlertsQueued).toBe(0);
      expect((await outboxRows()).length).toBe(1);
    });
  });

  it('nothing to alert -> returns all zeros, no rows written', async () => {
    const result = await composeTickAlerts(env.DB, NOW);
    expect(result).toEqual({ incidentsOpened: 0, incidentAlertsQueued: 0, reviewAlertsQueued: 0, infoAlertsQueued: 0 });
    expect(await outboxRows()).toEqual([]);
  });
});
