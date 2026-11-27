import type { Env } from './env.js';
import { OPERATIONAL, REBASELINE } from './incident-types.js';

/**
 * alerts_outbox transport: queueAlert writes rows, flushAlerts sends them to Telegram when
 * credentials exist, deadman and dailyLiveness report on the collector itself. Callers compose the
 * message text; nothing here rewrites it. Without Telegram credentials rows stay queued; flushAlerts
 * checks env on every call, and rows older than ALERT_MAX_AGE_MS are expired, not replayed.
 */

export type AlertSeverity = 'info' | 'review' | 'incident' | 'heartbeat';

/** Bounds Telegram sends per `flushAlerts` invocation, to stay within the Worker's subrequest budget. */
const MAX_SENDS_PER_TICK = 5;

/** Dead-man staleness threshold: the last ok=1 tick must be at least this old before alerting. */
const DEADMAN_STALE_MS = 35 * 60 * 1000;

/** Dead-man alert dedupe window: at most one heartbeat alert queued per this many ms. */
const HEARTBEAT_DEDUPE_MS = 60 * 60 * 1000;

/**
 * An undelivered alert older than this is never sent: it is marked `DELIVERED_EXPIRED` instead.
 * Telegram can be absent or broken for days; an operator who finally connects it wants what is
 * happening now, not a replay of last week's queue ahead of anything current.
 */
export const ALERT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** `alerts_outbox.delivered` values: 0 = queued, 1 = sent to Telegram, 2 = expired unsent,
 * 3 = refused by Telegram for good (a 400 about the message itself), so it never blocks the queue again. */
export const DELIVERED_NO = 0;
export const DELIVERED_YES = 1;
export const DELIVERED_EXPIRED = 2;
export const DELIVERED_REJECTED = 3;

/**
 * Telegram refuses a message over 4,096 characters, every time. Such a row stayed the oldest in the
 * queue and held back every alert behind it for a day (collector_error alerts carry the RPC
 * request body and can run past the limit). Alerts are cut to this length when queued and
 * again when sent, keeping the start, which says what failed.
 */
export const ALERT_MAX_CHARS = 3500;

/** Telegram's 400 descriptions for a message it will never accept, whatever the configuration. */
const MESSAGE_REFUSED = /message is too long|can't parse entities|text must be non-empty|message text is empty/i;

export function fitAlert(message: string): string {
  if (message.length <= ALERT_MAX_CHARS) return message;
  const note = ` … [cut from ${message.length} characters]`;
  return message.slice(0, ALERT_MAX_CHARS - note.length) + note;
}

/** `alert_type` of the summary row a flush queues when it expires others. */
export const EXPIRY_SUMMARY_TYPE = 'alerts_expired';

/** `alert_type` of the once-a-day liveness message (see `dailyLiveness`). */
export const LIVENESS_TYPE = 'collector_alive';
const LIVENESS_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Default (alert_type, token_id) dedupe window for queueAlert. */
export const ALERT_DEDUPE_WINDOW_MS = 60 * 60 * 1000;

/** Which alert this is for dedupe: a rule name (R1-R5), an incident type or another caller-chosen
 * key; `tokenId` is null for a chain-wide alert. */
export interface AlertDedupeKey {
  alertType: string;
  tokenId: number | null;
  /** Overrides `ALERT_DEDUPE_WINDOW_MS` for alerts that should repeat less often than hourly. */
  windowMs?: number;
}

interface OutboxRow {
  id: number;
  severity: string;
  alert_type: string | null;
  message: string;
}

/**
 * How a queued alert reads on Telegram: the level the phone shows first, and whether it rings.
 * CRITICAL: the chain and the ledger disagree, the collector stopped (dead-man), or anything else
 * filed as an incident. IMPORTANT: something to check, including pegproof's own read failures and
 * a rebaseline (usually a registry change), and the summary of alerts that expired unsent (it is
 * queued as info, but the expired rows may have been critical). INFO arrives silently.
 */
export function alertLevel(severity: string, alertType: string | null): { label: string; silent: boolean } {
  if (alertType === EXPIRY_SUMMARY_TYPE) return { label: '🟠 IMPORTANT', silent: false };
  if (severity === 'info') return { label: '⚪ INFO', silent: true };
  const ownProblem = alertType !== null && (OPERATIONAL.includes(alertType) || alertType === REBASELINE);
  if (severity === 'heartbeat' || (severity === 'incident' && !ownProblem)) return { label: '🔴 CRITICAL', silent: false };
  return { label: '🟠 IMPORTANT', silent: false };
}

interface AlertTsRow {
  ts: string;
}

/**
 * Queues one alerts_outbox row with delivered=0; returns false if `dedupe` suppressed it. With
 * `dedupe`, an alert with the same (alertType, tokenId) queued within the window, delivered or not,
 * suppresses this one: a flush can deliver an alert in the tick it was queued, so a
 * `delivered = 0` check would let it repeat. Callers queuing many alerts at once (composeTickAlerts)
 * pre-fetch and filter in memory instead.
 */
export async function queueAlert(
  db: D1Database,
  severity: AlertSeverity,
  message: string,
  nowIso: string,
  dedupe?: AlertDedupeKey
): Promise<boolean> {
  if (dedupe) {
    const cutoff = new Date(Date.parse(nowIso) - (dedupe.windowMs ?? ALERT_DEDUPE_WINDOW_MS)).toISOString();
    const existing = await db
      .prepare('SELECT 1 FROM alerts_outbox WHERE ts >= ? AND alert_type = ? AND token_id IS ? LIMIT 1')
      .bind(cutoff, dedupe.alertType, dedupe.tokenId)
      .first();
    if (existing) return false;
  }
  await db
    .prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, ?, ?, 0, ?, ?)')
    .bind(nowIso, severity, fitAlert(message), dedupe?.alertType ?? null, dedupe?.tokenId ?? null)
    .run();
  return true;
}

/** Removes the bot token from an error's message and stack before logging; a fetch error can embed
 * the request URL, which contains it. */
function redactToken(e: unknown, token: string): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  const redacted = new Error(err.message.replaceAll(token, 'TELEGRAM_BOT_TOKEN_REDACTED'));
  redacted.name = err.name;
  if (err.stack) redacted.stack = err.stack.replaceAll(token, 'TELEGRAM_BOT_TOKEN_REDACTED');
  return redacted;
}

/**
 * Drains up to MAX_SENDS_PER_TICK undelivered rows to Telegram, after expiring rows older than
 * ALERT_MAX_AGE_MS (expireStaleAlerts). Incidents and the dead-man go first, then reviews and the
 * expired-unsent summary, then info, oldest first within each: a burst of silent R1/R3 rows must not
 * hold a critical alert back for ticks, or past its expiry.
 *
 * Without both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID it returns before any D1 query: the
 * SELECT over an ever-growing outbox had reached 1,472 rows, ~212k reads/day. `kept: 0` there means
 * "not counted", not "empty".
 *
 * A row is marked delivered only on HTTP 200 with a JSON body `ok === true` (Telegram can pair 200
 * with `ok: false`). Any other outcome leaves it queued; this function never throws, and logs
 * network failures with the bot token redacted. Returns rows sent this call and rows still queued.
 */
export async function flushAlerts(db: D1Database, env: Env, nowIso: string): Promise<{ sent: number; kept: number }> {
  const hasCreds = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  if (!hasCreds) {
    return { sent: 0, kept: 0 };
  }

  await expireStaleAlerts(db, nowIso);

  const rows = (
    (
      await db
        .prepare(
          `SELECT id, severity, alert_type, message FROM alerts_outbox WHERE delivered = 0
           ORDER BY CASE WHEN severity IN ('incident', 'heartbeat') THEN 0
                         WHEN severity = 'info' AND (alert_type IS NULL OR alert_type <> ?) THEN 2
                         ELSE 1 END, id
           LIMIT ?`
        )
        .bind(EXPIRY_SUMMARY_TYPE, MAX_SENDS_PER_TICK)
        .all()
    ).results ?? []
  ) as unknown as OutboxRow[];
  // A short page is the whole backlog; a full one may not be, so only then count it (without loading
  // its messages).
  const queued =
    rows.length < MAX_SENDS_PER_TICK
      ? rows.length
      : ((await db.prepare('SELECT COUNT(*) AS n FROM alerts_outbox WHERE delivered = 0').first<{ n: number }>())?.n ?? rows.length);

  let sent = 0;
  for (const row of rows) {
    if (await sendOutboxRow(db, env, row)) sent++;
  }

  return { sent, kept: queued - sent };
}

/**
 * Sends one outbox row to Telegram and marks it delivered. Returns whether it was delivered.
 * Never throws: every failure leaves the row queued for a later attempt.
 */
async function sendOutboxRow(db: D1Database, env: Env, row: OutboxRow): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN as string;
  const chatId = env.TELEGRAM_CHAT_ID as string;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const level = alertLevel(row.severity, row.alert_type);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: fitAlert(`${level.label} · ${row.message}`),
        ...(level.silent ? { disable_notification: true } : {}),
      }),
    });
    let bodyOk = false;
    let description = '';
    try {
      const body = (await response.json()) as { ok?: unknown; description?: unknown };
      bodyOk = response.status === 200 && body?.ok === true;
      description = typeof body?.description === 'string' ? body.description : '';
    } catch {
      bodyOk = false; // unparseable body: treat as failure, never throw
    }
    if (!bodyOk) {
      // Telegram refusing the message itself would refuse it again on every tick while it blocks the
      // rows behind it, so it is marked and skipped. Every other failure stays queued: 401/403 and
      // "chat not found" are configuration, and dropping alerts over them would hide that; 429, 5xx
      // and unparseable bodies may pass later.
      if (response.status === 400 && MESSAGE_REFUSED.test(description)) {
        await db.prepare('UPDATE alerts_outbox SET delivered = ? WHERE id = ?').bind(DELIVERED_REJECTED, row.id).run();
        console.error(`flushAlerts: telegram refused alert ${row.id}: ${description}; marked rejected`);
      }
      return false;
    }
    await db.prepare('UPDATE alerts_outbox SET delivered = ? WHERE id = ?').bind(DELIVERED_YES, row.id).run();
    return true;
  } catch (e) {
    // Network failure: row stays queued, retried on a future flush.
    console.error('flushAlerts: telegram send failed:', redactToken(e, token).message);
    return false;
  }
}

/**
 * Marks every queued alert older than `ALERT_MAX_AGE_MS` as expired and, when any were, queues ONE
 * short summary so the operator learns the queue was trimmed instead of finding it silently
 * shorter. The count and the time span are read in the same batch as the UPDATE, so the summary
 * describes exactly the rows that were expired.
 *
 * Expired summaries do not breed summaries: rows of `EXPIRY_SUMMARY_TYPE` are expired with the
 * rest but not counted, otherwise a summary that itself aged out would announce its own expiry
 * forever. The `ts < cutoff` comparison is a string compare, which is correct because every `ts`
 * in this table is a fixed-width UTC ISO timestamp.
 */
async function expireStaleAlerts(db: D1Database, nowIso: string): Promise<number> {
  const cutoff = new Date(Date.parse(nowIso) - ALERT_MAX_AGE_MS).toISOString();
  const [summary] = await db.batch<{ n: number; oldest: string | null; newest: string | null }>([
    db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(ts) AS oldest, MAX(ts) AS newest FROM alerts_outbox
           WHERE delivered = ? AND ts < ? AND (alert_type IS NULL OR alert_type != ?)`
      )
      .bind(DELIVERED_NO, cutoff, EXPIRY_SUMMARY_TYPE),
    db.prepare('UPDATE alerts_outbox SET delivered = ? WHERE delivered = ? AND ts < ?').bind(DELIVERED_EXPIRED, DELIVERED_NO, cutoff),
  ]);
  const row = summary?.results?.[0];
  const expired = row?.n ?? 0;
  if (expired === 0) return 0;
  // Inserted directly, not through queueAlert's dedupe: collapsing two summaries would
  // under-report how many alerts were dropped.
  await db
    .prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, ?, ?, ?, ?, NULL)')
    .bind(
      nowIso,
      'info',
      `${expired} alert${expired === 1 ? '' : 's'} older than 24h expired unsent (queued ${row?.oldest} to ${row?.newest})`,
      DELIVERED_NO,
      EXPIRY_SUMMARY_TYPE
    )
    .run();
  return expired;
}

/**
 * Ops delivery check (`POST /__alert-test`): queues one test alert and tries to send exactly that
 * row. It is sent directly rather than through `flushAlerts` because the flush is oldest-first and
 * capped, so behind a backlog it would not reach the test row and the operator would learn nothing.
 * Returns `credentials: false` without touching the network when Telegram is not configured.
 */
export async function sendTestAlert(
  db: D1Database,
  env: Env,
  nowIso: string
): Promise<{ credentials: boolean; delivered: boolean }> {
  const message = `test alert from the pegproof collector (delivery check at ${nowIso})`;
  const credentials = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  const result = await db
    .prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, ?, ?, 0, ?, NULL)')
    .bind(nowIso, 'info', message, 'ops_test')
    .run();
  if (!credentials) return { credentials, delivered: false };
  const id = Number(result.meta.last_row_id);
  return { credentials, delivered: await sendOutboxRow(db, env, { id, severity: 'info', alert_type: 'ops_test', message }) };
}

interface CursorTsRow {
  updated_at: string;
}

interface SnapshotTsRow {
  ts: string;
}

/**
 * Queues a heartbeat alert when both signs of life, cursors.updated_at (ingest) and the latest
 * balance_snapshots.ts, are older than DEADMAN_STALE_MS. Either one advancing is proof of life: an
 * ingest stall on RPC 429s is routine and self-healing while snapshots keep landing (a check on
 * ticks.ok raised 33 false alerts). With neither row present there is nothing to assess yet.
 * At most one heartbeat per HEARTBEAT_DEDUPE_MS.
 */
export async function deadman(db: D1Database, nowIso: string): Promise<void> {
  const cursorRow = await db.prepare('SELECT updated_at FROM cursors WHERE id = 1').first<CursorTsRow>();
  const snapshotRow = await db.prepare('SELECT ts FROM balance_snapshots ORDER BY ts DESC LIMIT 1').first<SnapshotTsRow>();
  if (!cursorRow && !snapshotRow) return;

  const nowMs = Date.parse(nowIso);
  const cursorAgeMs = cursorRow ? nowMs - Date.parse(cursorRow.updated_at) : Infinity;
  const snapshotAgeMs = snapshotRow ? nowMs - Date.parse(snapshotRow.ts) : Infinity;
  if (Math.min(cursorAgeMs, snapshotAgeMs) <= DEADMAN_STALE_MS) return; // at least one subsystem progressed recently — alive

  // The more recent of the two is the collector's last sign of life.
  const lastSignOfLife = cursorAgeMs <= snapshotAgeMs ? cursorRow!.updated_at : snapshotRow!.ts;

  const lastHeartbeat = await db
    .prepare("SELECT ts FROM alerts_outbox WHERE severity = 'heartbeat' ORDER BY id DESC LIMIT 1")
    .first<AlertTsRow>();
  if (lastHeartbeat) {
    const lastHeartbeatMs = Date.parse(lastHeartbeat.ts);
    if (nowMs - lastHeartbeatMs <= HEARTBEAT_DEDUPE_MS) return;
  }

  await queueAlert(
    db,
    'heartbeat',
    `dead-man: no cursor/snapshot progress since ${lastSignOfLife} (now ${nowIso})`,
    nowIso
  );
}

/**
 * Once-a-day "still alive" message. deadman stays quiet while hourly snapshots land, so a silent
 * chat cannot tell "fine" from "alert path broken"; a day without this message means the pipeline
 * is down. The 24h gate reads the outbox delivered or not, and severity is `info` so it never
 * affects deadman's heartbeat dedupe.
 */
export async function dailyLiveness(db: D1Database, nowIso: string): Promise<boolean> {
  const cutoff = new Date(Date.parse(nowIso) - LIVENESS_INTERVAL_MS).toISOString();
  const recent = await db
    .prepare('SELECT 1 FROM alerts_outbox WHERE ts >= ? AND alert_type = ? LIMIT 1')
    .bind(cutoff, LIVENESS_TYPE)
    .first();
  if (recent) return false;

  const stats = await db
    .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(ok), 0) AS ok FROM ticks WHERE ts >= ?')
    .bind(cutoff)
    .first<{ n: number; ok: number }>();
  const cursor = await db.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
  const cursorText = cursor ? `ledger cursor at block ${cursor.last_block}` : 'no ledger cursor yet';
  await db
    .prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, ?, ?, 0, ?, NULL)')
    .bind(nowIso, 'info', `collector alive: ${stats?.ok ?? 0} of ${stats?.n ?? 0} ticks ok in the last 24h, ${cursorText}`, LIVENESS_TYPE)
    .run();
  return true;
}
