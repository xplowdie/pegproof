import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
// @ts-ignore
import backfill from '../migrations/2026-10-status-and-multipliers.sql?raw';
import { recordTickStatus, STATUS_INCIDENT_WINDOW_DAYS } from '../src/status-daily.js';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) await env.DB.exec(stmt);
  for (const t of ['ticks', 'integrity_incidents', 'public_status_daily']) await env.DB.exec(`DELETE FROM ${t}`);
}

interface DayRow {
  day: string;
  ticks_total: number;
  ticks_ok: number;
  ticks_incomplete: number;
  incidents_opened: number;
  incidents_resolved: number;
}

async function days(): Promise<DayRow[]> {
  return ((await env.DB
    .prepare('SELECT day, ticks_total, ticks_ok, ticks_incomplete, incidents_opened, incidents_resolved FROM public_status_daily ORDER BY day')
    .all()).results ?? []) as unknown as DayRow[];
}

async function openIncident(openedAt: string, type: string, resolved = 0) {
  await env.DB.prepare("INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (NULL, ?, ?, 'x', ?)")
    .bind(openedAt, type, resolved)
    .run();
}

/** Counts the statements a call prepares, as the tick's own D1 counter does. */
function countingDb(): { db: D1Database; prepared: () => number } {
  let n = 0;
  const db = new Proxy(env.DB, {
    get(target, prop, receiver) {
      if (prop === 'prepare') return (sql: string) => { n++; return target.prepare(sql); };
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db, prepared: () => n };
}

const silent = () => {};

describe('recordTickStatus', () => {
  beforeEach(resetDb);

  it('counts each tick on its UTC day: ok, not ok, and could not finish', async () => {
    await recordTickStatus(env.DB, '2026-10-14T23:55:00.000Z', 'ok', silent);
    await recordTickStatus(env.DB, '2026-10-15T00:05:00.000Z', 'ok', silent);
    await recordTickStatus(env.DB, '2026-10-15T00:15:00.000Z', 'not-ok', silent);
    await recordTickStatus(env.DB, '2026-10-15T00:25:00.000Z', 'incomplete', silent);
    expect(await days()).toEqual([
      { day: '2026-10-14', ticks_total: 1, ticks_ok: 1, ticks_incomplete: 0, incidents_opened: 0, incidents_resolved: 0 },
      { day: '2026-10-15', ticks_total: 3, ticks_ok: 1, ticks_incomplete: 1, incidents_opened: 0, incidents_resolved: 0 },
    ]);
  });

  it('recounts integrity incidents per opening day, leaving collector read errors out', async () => {
    await openIncident('2026-10-14T10:00:00.000Z', 'r0b_divergence');
    await openIncident('2026-10-14T11:00:00.000Z', 'rebaseline', 1);
    await openIncident('2026-10-14T12:00:00.000Z', 'collector_error');
    await recordTickStatus(env.DB, '2026-10-15T00:05:00.000Z', 'ok', silent);
    expect((await days()).find((d) => d.day === '2026-10-14')).toMatchObject({ ticks_total: 0, incidents_opened: 2, incidents_resolved: 1 });

    // A later resolution shows on the day the incident was opened.
    await env.DB.exec("UPDATE integrity_incidents SET resolved = 1 WHERE type = 'r0b_divergence'");
    await recordTickStatus(env.DB, '2026-10-15T00:15:00.000Z', 'ok', silent);
    expect((await days()).find((d) => d.day === '2026-10-14')).toMatchObject({ incidents_opened: 2, incidents_resolved: 2 });
  });

  it(`recounts only the last ${STATUS_INCIDENT_WINDOW_DAYS} days`, async () => {
    await openIncident('2026-08-01T10:00:00.000Z', 'r0a_divergence');
    await recordTickStatus(env.DB, '2026-10-15T00:05:00.000Z', 'ok', silent);
    expect((await days()).map((d) => d.day)).toEqual(['2026-10-15']);
  });

  it('costs two statements per tick', async () => {
    const { db, prepared } = countingDb();
    await recordTickStatus(db, '2026-10-15T00:05:00.000Z', 'ok', silent);
    expect(prepared()).toBe(2);
  });

  it('without the table (migration not applied) it logs once and never throws', async () => {
    await env.DB.exec('DROP TABLE public_status_daily');
    const lines: string[] = [];
    await expect(recordTickStatus(env.DB, '2026-10-15T00:05:00.000Z', 'ok', (l) => lines.push(l))).resolves.toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/status-daily.*no such table/);
  });
});

describe('the backfill in 2026-10-status-and-multipliers.sql', () => {
  beforeEach(resetDb);

  async function runFile() {
    const statements = (backfill as string)
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of statements) await env.DB.prepare(s).run();
  }

  async function tick(ts: string, ok: number, note: string) {
    await env.DB.prepare('INSERT INTO ticks (ts, ok, note) VALUES (?, ?, ?)').bind(ts, ok, note).run();
  }

  it('gives the same days as the collector would have written, and running it again changes nothing', async () => {
    const ticks: [string, 'ok' | 'not-ok' | 'incomplete', string][] = [
      ['2026-10-13T08:00:00.000Z', 'ok', 'ingest 1-2 inserted=0 chunks=1; d1_statements=40 wall_ms=900'],
      ['2026-10-13T08:10:00.000Z', 'not-ok', 'ingest stalled: rate-limited; d1_statements=40 wall_ms=900'],
      ['2026-10-13T08:20:00.000Z', 'incomplete', 'relay dispatched; resolveAnchors failed: timeout; d1_statements=3 wall_ms=10'],
      ['2026-10-14T08:00:00.000Z', 'incomplete', 'tick body failed: D1 gone; d1_statements=9 wall_ms=50'],
      ['2026-10-14T08:10:00.000Z', 'incomplete', 'makeClients failed: no key'],
      ['2026-10-14T08:20:00.000Z', 'incomplete', 'runTick threw unexpectedly: boom'],
      ['2026-10-14T08:30:00.000Z', 'not-ok', 'ingest skipped: cursor lag 2000000 > ceiling; d1_statements=40 wall_ms=900'],
    ];
    await openIncident('2026-10-13T09:00:00.000Z', 'rebaseline', 1);
    await openIncident('2026-10-13T09:00:00.000Z', 'collector_error');
    for (const [ts, outcome] of ticks) await recordTickStatus(env.DB, ts, outcome, silent);
    const live = await days();

    await env.DB.exec('DELETE FROM public_status_daily');
    for (const [ts, outcome, note] of ticks) await tick(ts, outcome === 'ok' ? 1 : 0, note);
    await runFile();
    expect(await days()).toEqual(live);
    expect(live).toEqual([
      { day: '2026-10-13', ticks_total: 3, ticks_ok: 1, ticks_incomplete: 1, incidents_opened: 1, incidents_resolved: 1 },
      { day: '2026-10-14', ticks_total: 4, ticks_ok: 0, ticks_incomplete: 3, incidents_opened: 0, incidents_resolved: 0 },
    ]);

    await runFile();
    expect(await days()).toEqual(live);
  });
});
