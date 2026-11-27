import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { alertLevel, EXPIRY_SUMMARY_TYPE, queueAlert, flushAlerts, deadman, dailyLiveness, sendTestAlert, ALERT_MAX_AGE_MS, ALERT_MAX_CHARS, DELIVERED_EXPIRED, DELIVERED_REJECTED } from '../src/alerts.js';
import type { Env } from '../src/env.js';

const NOW = '2026-09-02T12:00:00.000Z';
const TOKEN = 'secret-bot-token-123';
const CHAT_ID = 'chat-456';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  await env.DB.exec('DELETE FROM alerts_outbox');
  await env.DB.exec('DELETE FROM ticks');
  await env.DB.exec('DELETE FROM balance_snapshots');
  await env.DB.exec('DELETE FROM cursors');
  await env.DB.exec('DELETE FROM token_history_proof');
  await env.DB.exec('DELETE FROM token_days');
  await env.DB.exec('DELETE FROM public_token_series');
  await env.DB.exec('DELETE FROM tokens');
}

async function outboxRows() {
  return ((await env.DB.prepare('SELECT * FROM alerts_outbox ORDER BY id').all()).results ?? []) as any[];
}

// The deadman's own fixtures (freshness-based, replacing the old ticks.ok design):
async function seedCursor(updatedAt: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 100, ?, ?)')
    .bind('0x' + 'a'.repeat(64), updatedAt)
    .run();
}
async function seedSnapshot(ts: string) {
  // INSERT OR IGNORE: safe to call more than once per test (balance_snapshots.token_id FK needs
  // a tokens row to exist) without a separate per-test seeding flag to keep in sync with resetDb.
  await env.DB.prepare(
    'INSERT OR IGNORE INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, ?, ?, ?, ?)'
  )
    .bind('0x1111111111111111111111111111111111111111', 'TEST', 18, 'unknown', '[]')
    .run();
  await env.DB.prepare(
    `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
     VALUES (1, ?, 100, ?, NULL, '1000', NULL, 1, 1)`
  )
    .bind(ts, '0x' + 'b'.repeat(64))
    .run();
}

async function seedQueuedRow(message: string) {
  await env.DB.prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered) VALUES (?, ?, ?, 0)')
    .bind(NOW, 'review', message)
    .run();
}

function envWithCreds(): Env {
  return { ...(env as unknown as Env), TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT_ID };
}

function envNoCreds(): Env {
  return { ...(env as unknown as Env), TELEGRAM_BOT_TOKEN: undefined, TELEGRAM_CHAT_ID: undefined };
}

describe('queueAlert', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('inserts a row with delivered=0 and the given severity/message/ts', async () => {
    const queued = await queueAlert(env.DB, 'review', 'unexplained supply delta on token X', NOW);
    expect(queued).toBe(true);

    const rows = await outboxRows();
    expect(rows.length).toBe(1);
    expect(rows[0].severity).toBe('review');
    expect(rows[0].message).toBe('unexplained supply delta on token X');
    expect(rows[0].delivered).toBe(0);
    expect(rows[0].ts).toBe(NOW);
    // no dedupe key passed -> alert_type/token_id stay NULL, exactly the legacy (pre-dedupe-key) shape.
    expect(rows[0].alert_type).toBeNull();
    expect(rows[0].token_id).toBeNull();
  });

  describe('dedupe', () => {
    it('with a dedupe key, a second call within the hour for the same (alertType, tokenId) is a no-op', async () => {
      const first = await queueAlert(env.DB, 'incident', 'first', NOW, { alertType: 'collector_error', tokenId: 5 });
      expect(first).toBe(true);

      const second = await queueAlert(env.DB, 'incident', 'second (should be suppressed)', '2026-09-02T12:10:00.000Z', {
        alertType: 'collector_error',
        tokenId: 5,
      });
      expect(second).toBe(false);

      const rows = await outboxRows();
      expect(rows.length).toBe(1);
      expect(rows[0].message).toBe('first');
    });

    it('a DIFFERENT tokenId with the same alertType is not deduped — both queue', async () => {
      await queueAlert(env.DB, 'incident', 'token 5', NOW, { alertType: 'collector_error', tokenId: 5 });
      const queued = await queueAlert(env.DB, 'incident', 'token 6', NOW, { alertType: 'collector_error', tokenId: 6 });
      expect(queued).toBe(true);
      expect((await outboxRows()).length).toBe(2);
    });

    it('a DIFFERENT alertType with the same tokenId is not deduped — both queue', async () => {
      await queueAlert(env.DB, 'incident', 'collector_error', NOW, { alertType: 'collector_error', tokenId: 5 });
      const queued = await queueAlert(env.DB, 'incident', 'rebaseline', NOW, { alertType: 'rebaseline', tokenId: 5 });
      expect(queued).toBe(true);
      expect((await outboxRows()).length).toBe(2);
    });

    it('a chain-wide alert dedupes against another chain-wide alert of the same type', async () => {
      await queueAlert(env.DB, 'incident', 'gap declared', NOW, { alertType: 'rebaseline', tokenId: null });
      const queued = await queueAlert(env.DB, 'incident', 'gap declared again', '2026-09-02T12:05:00.000Z', {
        alertType: 'rebaseline',
        tokenId: null,
      });
      expect(queued).toBe(false);
      expect((await outboxRows()).length).toBe(1);
    });

    it('an identical already-delivered alert still blocks a new one within the window', async () => {
      await queueAlert(env.DB, 'incident', 'first', NOW, { alertType: 'collector_error', tokenId: 5 });
      const rows = await outboxRows();
      await env.DB.prepare('UPDATE alerts_outbox SET delivered = 1 WHERE id = ?').bind(rows[0].id).run();

      const queued = await queueAlert(env.DB, 'incident', 'second (should be suppressed)', '2026-09-02T12:10:00.000Z', {
        alertType: 'collector_error',
        tokenId: 5,
      });
      expect(queued).toBe(false);
      expect((await outboxRows()).length).toBe(1);
    });

    it('an identical undelivered alert OUTSIDE the 1-hour window does not dedupe', async () => {
      await queueAlert(env.DB, 'incident', 'first', '2026-09-02T10:59:59.000Z', { alertType: 'collector_error', tokenId: 5 }); // just over 1h before NOW
      const queued = await queueAlert(env.DB, 'incident', 'second', NOW, { alertType: 'collector_error', tokenId: 5 });
      expect(queued).toBe(true);
      expect((await outboxRows()).length).toBe(2);
    });

    it('boundary: an identical undelivered alert exactly 1 hour old still dedupes (>=)', async () => {
      await queueAlert(env.DB, 'incident', 'first', '2026-09-02T11:00:00.000Z', { alertType: 'collector_error', tokenId: 5 }); // exactly 1h before NOW
      const queued = await queueAlert(env.DB, 'incident', 'second', NOW, { alertType: 'collector_error', tokenId: 5 });
      expect(queued).toBe(false);
      expect((await outboxRows()).length).toBe(1);
    });
  });
});

describe('flushAlerts', () => {
  beforeEach(async () => {
    await resetDb();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('no-token env: rows stay queued, fetch is never called and no D1 query is made', async () => {
    await seedQueuedRow('alert one');
    await seedQueuedRow('alert two');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const originalPrepare = env.DB.prepare.bind(env.DB);
    let prepareCalls = 0;
    (env.DB as any).prepare = (sql: string) => {
      prepareCalls += 1;
      return originalPrepare(sql);
    };

    let result;
    try {
      result = await flushAlerts(env.DB, envNoCreds(), NOW);
    } finally {
      (env.DB as any).prepare = originalPrepare;
    }

    // Short-circuits before the SELECT, which otherwise ran every tick against a growing outbox with no creds.
    // `kept: 0` means "nothing tracked by this call" (it queried nothing), not "the backlog is empty".
    expect(result).toEqual({ sent: 0, kept: 0 });
    expect(prepareCalls).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = await outboxRows();
    expect(rows.length).toBe(2); // both rows genuinely still there — untouched, not merely unread
    expect(rows.every((r) => r.delivered === 0)).toBe(true);
  });

  it('a missing chat id only also keeps rows queued, with zero D1 queries', async () => {
    await seedQueuedRow('alert one');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const originalPrepare = env.DB.prepare.bind(env.DB);
    let prepareCalls = 0;
    (env.DB as any).prepare = (sql: string) => {
      prepareCalls += 1;
      return originalPrepare(sql);
    };

    let result;
    try {
      result = await flushAlerts(env.DB, { ...(env as unknown as Env), TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: undefined }, NOW);
    } finally {
      (env.DB as any).prepare = originalPrepare;
    }

    expect(result).toEqual({ sent: 0, kept: 0 });
    expect(prepareCalls).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('HTTP 200 with body {ok:true} marks the row delivered and posts to the Telegram sendMessage endpoint', async () => {
    await seedQueuedRow('urgent alert');
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await flushAlerts(env.DB, envWithCreds(), NOW);

    expect(result).toEqual({ sent: 1, kept: 0 });
    const rows = await outboxRows();
    expect(rows[0].delivered).toBe(1);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body).toEqual({ chat_id: CHAT_ID, text: '🟠 IMPORTANT · urgent alert' });
  });

  it('an incident queued behind a burst of info rows goes out in the first flush', async () => {
    for (let i = 0; i < 6; i++) {
      await env.DB.prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered) VALUES (?, ?, ?, 0)').bind(NOW, 'info', `fyi ${i}`).run();
    }
    await env.DB.prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered) VALUES (?, ?, ?, 0)').bind(NOW, 'incident', 'divergence').run();
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await flushAlerts(env.DB, envWithCreds(), NOW);

    const texts = fetchSpy.mock.calls.map((c) => JSON.parse(c[1].body).text as string);
    expect(texts[0]).toBe('🔴 CRITICAL · divergence');
    expect(texts.slice(1)).toEqual(['⚪ INFO · fyi 0', '⚪ INFO · fyi 1', '⚪ INFO · fyi 2', '⚪ INFO · fyi 3']);
    expect(result).toEqual({ sent: 5, kept: 2 });
  });

  it('an info row goes out silently, labelled INFO', async () => {
    await env.DB.prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered) VALUES (?, ?, ?, 0)').bind(NOW, 'info', 'fyi').run();
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    await flushAlerts(env.DB, envWithCreds(), NOW);

    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({ chat_id: CHAT_ID, text: '⚪ INFO · fyi', disable_notification: true });
  });

  it('non-200 response keeps the row (delivered=0) and does not throw', async () => {
    await seedQueuedRow('will fail');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":false}', { status: 500 })));

    const result = await flushAlerts(env.DB, envWithCreds(), NOW);

    expect(result).toEqual({ sent: 0, kept: 1 });
    const rows = await outboxRows();
    expect(rows[0].delivered).toBe(0);
  });

  it('HTTP 200 with body {ok:false} keeps the row (delivered=0): status alone is not sufficient', async () => {
    await seedQueuedRow('paired 200 with ok:false');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":false}', { status: 200 })));

    const result = await flushAlerts(env.DB, envWithCreds(), NOW);

    expect(result).toEqual({ sent: 0, kept: 1 });
    const rows = await outboxRows();
    expect(rows[0].delivered).toBe(0);
  });

  it('HTTP 200 with an unparseable body keeps the row (delivered=0) and does not throw', async () => {
    await seedQueuedRow('malformed body');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));

    await expect(flushAlerts(env.DB, envWithCreds(), NOW)).resolves.toEqual({ sent: 0, kept: 1 });
    const rows = await outboxRows();
    expect(rows[0].delivered).toBe(0);
  });

  it('network failure (rejected fetch) keeps the row and does not throw', async () => {
    await seedQueuedRow('network blip');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(flushAlerts(env.DB, envWithCreds(), NOW)).resolves.toEqual({ sent: 0, kept: 1 });
    const rows = await outboxRows();
    expect(rows[0].delivered).toBe(0);
  });

  it('sends at most MAX_SENDS_PER_TICK rows, oldest first, and reports the rest as kept', async () => {
    for (let i = 0; i < 8; i++) await seedQueuedRow(`m${i}`);
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    expect(await flushAlerts(env.DB, envWithCreds(), NOW)).toEqual({ sent: 5, kept: 3 });
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect((await outboxRows()).map((r) => r.delivered)).toEqual([1, 1, 1, 1, 1, 0, 0, 0]);
  });

  it('a row Telegram refuses for good (400) is marked rejected and no longer holds back the rows behind it', async () => {
    // 2026-10-24: eight 5,101-character alerts were refused every tick and, as the oldest, blocked
    // every later alert for a day.
    for (let i = 0; i < 6; i++) await seedQueuedRow(i < 5 ? `refused ${i}` : 'fine');
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init: RequestInit) =>
      String(init.body).includes('refused')
        ? new Response('{"ok":false,"description":"Bad Request: message is too long"}', { status: 400 })
        : new Response('{"ok":true}', { status: 200 })
    );
    vi.stubGlobal('fetch', fetchSpy);
    expect(await flushAlerts(env.DB, envWithCreds(), NOW)).toEqual({ sent: 0, kept: 6 });
    expect((await outboxRows()).map((r) => r.delivered)).toEqual([...Array(5).fill(DELIVERED_REJECTED), 0]);
    expect(await flushAlerts(env.DB, envWithCreds(), NOW)).toEqual({ sent: 1, kept: 0 });
    expect((await outboxRows()).at(-1)!.delivered).toBe(1);
  });

  it.each([
    [429, '{"ok":false,"description":"Too Many Requests: retry after 5"}'],
    [401, '{"ok":false,"description":"Unauthorized"}'],
    [403, '{"ok":false,"description":"Forbidden: bot was blocked by the user"}'],
    [400, '{"ok":false,"description":"Bad Request: chat not found"}'],
  ])('HTTP %i is not a refusal of the message (rate limit or configuration): the row stays queued', async (status, body) => {
    await seedQueuedRow('kept');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));
    expect(await flushAlerts(env.DB, envWithCreds(), NOW)).toEqual({ sent: 0, kept: 1 });
    expect((await outboxRows())[0].delivered).toBe(0);
  });

  it('a row longer than the Telegram limit is sent cut to ALERT_MAX_CHARS, keeping its start', async () => {
    await seedQueuedRow('START ' + 'y'.repeat(6000));
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await flushAlerts(env.DB, envWithCreds(), NOW);
    const text = JSON.parse(String(fetchSpy.mock.calls[0]![1].body)).text as string;
    expect(text.length).toBe(ALERT_MAX_CHARS);
    expect(text.startsWith('🟠 IMPORTANT · START ')).toBe(true);
  });

  it('queueAlert stores a message longer than the limit already cut', async () => {
    await queueAlert(env.DB, 'incident', 'z'.repeat(9000), NOW);
    expect((await outboxRows())[0].message.length).toBe(ALERT_MAX_CHARS);
  });

  it('caps sends at 5 per invocation even when more rows are queued', async () => {
    for (let i = 0; i < 7; i++) {
      await seedQueuedRow(`alert ${i}`);
    }
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await flushAlerts(env.DB, envWithCreds(), NOW);

    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(result).toEqual({ sent: 5, kept: 2 });

    const rows = await outboxRows();
    const delivered = rows.filter((r) => r.delivered === 1);
    const stillQueued = rows.filter((r) => r.delivered === 0);
    expect(delivered.length).toBe(5);
    expect(stillQueued.length).toBe(2);
    // the oldest rows are the ones sent (FIFO order)
    expect(delivered.map((r) => r.message)).toEqual(['alert 0', 'alert 1', 'alert 2', 'alert 3', 'alert 4']);
  });

  it('never surfaces the raw bot token: a fetch rejection embedding the token in its message is redacted before being logged', async () => {
    await seedQueuedRow('token leak risk');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error(`HttpRequestError: fetch failed for url https://api.telegram.org/bot${TOKEN}/sendMessage`))
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await flushAlerts(env.DB, envWithCreds(), NOW);

    expect(errorSpy).toHaveBeenCalled();
    const loggedText = errorSpy.mock.calls.map((call) => call.map((a) => String(a)).join(' ')).join('\n');
    expect(loggedText).not.toContain(TOKEN);
    expect(loggedText).toContain('TELEGRAM_BOT_TOKEN_REDACTED');

    const rows = await outboxRows();
    expect(rows[0].delivered).toBe(0);
  });
});

describe('deadman (freshness-based, replacing the old ticks.ok design)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('no cursor and no snapshot yet: queues nothing', async () => {
    await deadman(env.DB, NOW);
    expect(await outboxRows()).toEqual([]);
  });

  it('cursor updated within 35 minutes (snapshots stale or absent): queues nothing', async () => {
    await seedCursor('2026-09-02T11:30:00.000Z'); // 30 min before NOW
    await deadman(env.DB, NOW);
    expect(await outboxRows()).toEqual([]);
  });

  it('most recent snapshot within 35 minutes (cursor stale or absent): queues nothing', async () => {
    await seedSnapshot('2026-09-02T11:30:00.000Z'); // 30 min before NOW
    await deadman(env.DB, NOW);
    expect(await outboxRows()).toEqual([]);
  });

  it('boundary: the freshest of cursor/snapshot exactly 35 minutes old queues nothing', async () => {
    await seedCursor('2026-09-02T11:25:00.000Z'); // exactly 35 min before NOW
    await seedSnapshot('2026-09-02T10:00:00.000Z'); // much staler — cursor is the freshest signal
    await deadman(env.DB, NOW);
    expect(await outboxRows()).toEqual([]);
  });

  it('BOTH cursor and snapshot older than 35 minutes: queues exactly one heartbeat alert', async () => {
    await seedCursor('2026-09-02T11:00:00.000Z'); // 60 min before NOW
    await seedSnapshot('2026-09-02T10:50:00.000Z'); // 70 min before NOW
    await deadman(env.DB, NOW);

    const rows = await outboxRows();
    expect(rows.length).toBe(1);
    expect(rows[0].severity).toBe('heartbeat');
    expect(rows[0].delivered).toBe(0);
    expect(rows[0].message).toMatch(/no cursor\/snapshot progress since/);
  });

  it('a stale cursor with recent snapshots does not alert', async () => {
    await seedCursor('2026-09-02T10:00:00.000Z'); // 2 hours stale — ingest has been stalling on RPC issues
    await seedSnapshot('2026-09-02T11:45:00.000Z'); // 15 min ago — snapshots/detectors are alive and running fine
    await deadman(env.DB, NOW);
    expect(await outboxRows()).toEqual([]); // the collector is demonstrably alive — no false alarm
  });

  it('stale snapshots with a recently advanced cursor do not alert', async () => {
    await seedCursor('2026-09-02T11:50:00.000Z'); // 10 min ago — ingest is progressing
    await seedSnapshot('2026-09-02T09:00:00.000Z'); // 3 hours stale
    await deadman(env.DB, NOW);
    expect(await outboxRows()).toEqual([]);
  });

  it('the alert names whichever signal is the more recent sign of life', async () => {
    await seedCursor('2026-09-02T10:50:00.000Z'); // 70 min before NOW
    await seedSnapshot('2026-09-02T11:00:00.000Z'); // 60 min before NOW — the more recent of the two
    await deadman(env.DB, NOW);

    const rows = await outboxRows();
    expect(rows[0].message).toMatch(/no cursor\/snapshot progress since 2026-09-02T11:00:00\.000Z/);
  });

  it('fires once, not every tick: repeated calls within the same hour queue only one heartbeat', async () => {
    await seedCursor('2026-09-02T11:00:00.000Z'); // 60 min before NOW, never recovers
    await seedSnapshot('2026-09-02T11:00:00.000Z');

    await deadman(env.DB, NOW);
    await deadman(env.DB, '2026-09-02T12:10:00.000Z');
    await deadman(env.DB, '2026-09-02T12:30:00.000Z');
    await deadman(env.DB, '2026-09-02T12:59:00.000Z'); // just under 1hr since first heartbeat

    const rows = await outboxRows();
    expect(rows.filter((r) => r.severity === 'heartbeat').length).toBe(1);
  });

  it('fires again after the hourly dedupe window elapses, if still stale', async () => {
    await seedCursor('2026-09-02T11:00:00.000Z'); // never recovers
    await seedSnapshot('2026-09-02T11:00:00.000Z');

    await deadman(env.DB, NOW); // first heartbeat at 12:00:00
    await deadman(env.DB, '2026-09-02T13:00:01.000Z'); // just past 1hr since first heartbeat

    const rows = await outboxRows();
    const heartbeats = rows.filter((r) => r.severity === 'heartbeat');
    expect(heartbeats.length).toBe(2);
  });
});

describe('flushAlerts — age limit', () => {
  const OLD = '2026-09-01T10:00:00.000Z'; // more than 24h before NOW
  const FRESH = '2026-09-02T11:00:00.000Z';

  async function seed(ts: string, message: string, alertType: string | null = null) {
    await env.DB.prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type) VALUES (?, ?, ?, 0, ?)')
      .bind(ts, 'incident', message, alertType)
      .run();
  }

  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('expires alerts older than 24h without sending them, sends the current ones, and queues one summary', async () => {
    await seed(OLD, 'stale one');
    await seed('2026-09-01T11:00:00.000Z', 'stale two');
    await seed(FRESH, 'current');
    const fetchSpy = vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const result = await flushAlerts(env.DB, envWithCreds(), NOW);

    // Without the level label each message starts with (see alertLevel).
    const sentTexts = fetchSpy.mock.calls.map((c) => (JSON.parse(c[1].body).text as string).replace(/^\S+ [A-Z]+ · /, ''));
    expect(sentTexts).not.toContain('stale one');
    expect(sentTexts).not.toContain('stale two');
    expect(sentTexts).toContain('current');
    expect(sentTexts.some((t) => /^2 alerts older than 24h expired unsent/.test(t))).toBe(true);
    expect(result.kept).toBe(0);

    const rows = await outboxRows();
    const byMessage = (m: string) => rows.find((r) => r.message === m);
    expect(byMessage('stale one').delivered).toBe(DELIVERED_EXPIRED);
    expect(byMessage('stale two').delivered).toBe(DELIVERED_EXPIRED);
    expect(byMessage('current').delivered).toBe(1);
    expect(rows.filter((r) => r.alert_type === 'alerts_expired')).toHaveLength(1);
  });

  it('uses the singular for one expired alert and states the queued span', async () => {
    await seed(OLD, 'only one');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 })));

    await flushAlerts(env.DB, envWithCreds(), NOW);

    const summary = (await outboxRows()).find((r) => r.alert_type === 'alerts_expired');
    expect(summary.message).toBe(`1 alert older than 24h expired unsent (queued ${OLD} to ${OLD})`);
  });

  it('keeps an alert exactly at the age limit and expires one a millisecond past it', async () => {
    const cutoffMs = Date.parse(NOW) - ALERT_MAX_AGE_MS;
    await seed(new Date(cutoffMs).toISOString(), 'at the limit');
    await seed(new Date(cutoffMs - 1).toISOString(), 'just past the limit');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 })));

    await flushAlerts(env.DB, envWithCreds(), NOW);

    const rows = await outboxRows();
    expect(rows.find((r) => r.message === 'at the limit').delivered).toBe(1);
    expect(rows.find((r) => r.message === 'just past the limit').delivered).toBe(DELIVERED_EXPIRED);
  });

  it('queues no summary when nothing expired', async () => {
    await seed(FRESH, 'current');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('{"ok":true}', { status: 200 })));

    await flushAlerts(env.DB, envWithCreds(), NOW);

    expect((await outboxRows()).filter((r) => r.alert_type === 'alerts_expired')).toHaveLength(0);
  });

  it('does not announce the expiry of an old summary row: summaries never breed summaries', async () => {
    await seed(OLD, 'an old summary', 'alerts_expired');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await flushAlerts(env.DB, envWithCreds(), NOW);

    const rows = await outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].delivered).toBe(DELIVERED_EXPIRED);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('with no credentials it neither expires nor sends: the backlog stays exactly as queued', async () => {
    await seed(OLD, 'stale');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await flushAlerts(env.DB, envNoCreds(), NOW);

    expect((await outboxRows())[0].delivered).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a failed send leaves a current alert queued, and it expires on a flush 24h later', async () => {
    await seed(FRESH, 'will fail then age out');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":false}', { status: 500 })));
    await flushAlerts(env.DB, envWithCreds(), NOW);
    expect((await outboxRows())[0].delivered).toBe(0);

    const later = new Date(Date.parse(FRESH) + ALERT_MAX_AGE_MS + 60_000).toISOString();
    await flushAlerts(env.DB, envWithCreds(), later);
    expect((await outboxRows())[0].delivered).toBe(DELIVERED_EXPIRED);
  });
});

describe('queueAlert — per-key dedupe window override', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a 24h window suppresses a repeat five hours later that the default hourly window would allow', async () => {
    const key = { alertType: 'relay_dispatch_auth', tokenId: null, windowMs: 24 * 60 * 60 * 1000 };
    expect(await queueAlert(env.DB, 'incident', 'first', NOW, key)).toBe(true);
    expect(await queueAlert(env.DB, 'incident', 'second', '2026-09-02T17:00:00.000Z', key)).toBe(false);
    expect(await queueAlert(env.DB, 'incident', 'third', '2026-09-03T12:00:01.000Z', key)).toBe(true);
  });
});

describe('dailyLiveness', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('queues one info message per 24h, summarising the last day of ticks', async () => {
    await seedCursor('2026-09-02T11:55:00.000Z');
    await env.DB.prepare("INSERT INTO ticks (ts, ok, note) VALUES ('2026-09-02T10:00:00.000Z', 1, ''), ('2026-09-02T11:00:00.000Z', 0, ''), ('2026-08-30T11:00:00.000Z', 1, '')").run();

    expect(await dailyLiveness(env.DB, NOW)).toBe(true);
    expect(await dailyLiveness(env.DB, '2026-09-02T23:50:00.000Z')).toBe(false);

    const rows = await outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].severity).toBe('info');
    expect(rows[0].alert_type).toBe('collector_alive');
    expect(rows[0].message).toBe('collector alive: 1 of 2 ticks ok in the last 24h, ledger cursor at block 100');

    expect(await dailyLiveness(env.DB, '2026-09-03T12:00:01.000Z')).toBe(true);
    expect(await outboxRows()).toHaveLength(2);
  });

  it('is not a heartbeat row, so it never suppresses the dead-man alert', async () => {
    await dailyLiveness(env.DB, NOW);
    expect((await outboxRows()).filter((r) => r.severity === 'heartbeat')).toHaveLength(0);
  });
});

describe('sendTestAlert', () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('without credentials queues the row and reports it was not sent', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await sendTestAlert(env.DB, envNoCreds(), NOW)).toEqual({ credentials: false, delivered: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await outboxRows())[0].delivered).toBe(0);
  });

  it('reports a failed send as not delivered and leaves the row queued', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":false}', { status: 401 })));
    expect(await sendTestAlert(env.DB, envWithCreds(), NOW)).toEqual({ credentials: true, delivered: false });
    expect((await outboxRows())[0].delivered).toBe(0);
  });
});

describe('alertLevel', () => {
  it('a divergence, an unclassified incident and the dead-man are CRITICAL and ring', () => {
    for (const [severity, type] of [['incident', 'r0b_divergence'], ['incident', 'r0a_divergence'], ['incident', 'relay_dispatch_auth'], ['incident', null], ['heartbeat', null]] as const) {
      expect(alertLevel(severity, type)).toEqual({ label: '🔴 CRITICAL', silent: false });
    }
  });

  it('a collector read failure, a rebaseline and every review are IMPORTANT and ring', () => {
    for (const [severity, type] of [['incident', 'collector_error'], ['incident', 'rebaseline'], ['review', 'R2'], ['review', null]] as const) {
      expect(alertLevel(severity, type)).toEqual({ label: '🟠 IMPORTANT', silent: false });
    }
  });

  it('info is INFO and silent', () => {
    expect(alertLevel('info', 'R1')).toEqual({ label: '⚪ INFO', silent: true });
  });

  it('the summary of alerts that expired unsent rings, though it is queued as info', () => {
    expect(alertLevel('info', EXPIRY_SUMMARY_TYPE)).toEqual({ label: '🟠 IMPORTANT', silent: false });
  });
});

