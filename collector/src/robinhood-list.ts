import { queueAlert } from './alerts.js';
import { REGISTRY } from './registry.gen.js';
import {
  ASSET_STATUS_ACTIVE,
  MULTIPLIER_REL_TOLERANCE,
  ROBINHOOD_ASSETS_URL,
  diffRobinhoodAssets,
  multiplierRelativeDifference,
  multiplierToScaled,
  parseRobinhoodAssets,
  type RegistryRef,
  type RobinhoodListFinding,
} from '../../registry/src/robinhood-assets.js';

/**
 * Once per UTC day, compares the compiled REGISTRY with Robinhood's official Stock Token list
 * (GET https://api.robinhood.com/rhj/assets, the data behind docs.robinhood.com/chain/contracts/)
 * and queues alerts for what differs: a new official address (a human then runs
 * `npm run registry:sync` and deploys), a registry token missing from the list or not
 * ASSET_STATUS_ACTIVE, a symbol mismatch, a list entry that fails the registry's string rules, and
 * a list multiplier that differs from our latest stored ui_multiplier. Nothing here changes the
 * registry.
 *
 * Each finding alerts when it first appears and not again while it persists (fingerprints in
 * robinhood_list_check.open_findings); one that disappears and comes back alerts again. A failed
 * day (network, HTTP status, non-JSON, unexpected shape) raises nothing until
 * LIST_FAILURE_ALERT_DAYS consecutive failed days, then one alert; a success resets the count.
 * Cloudflare egress to api.robinhood.com can be refused: that is one more failed day.
 *
 * On a successful day it also stores Robinhood's current and pending multiplier for every registry
 * token in robinhood_token_multipliers (two statements however long the list is), which the token
 * page compares with the on-chain uiMultiplier. That store runs after the day's state is written
 * and its failure (the table missing before its migration, say) is logged and changes nothing else.
 *
 * Never throws. A skipped tick (already checked today) costs one D1 statement.
 */

/** Relative difference above which the list multiplier and our stored one disagree (shared with the
 * token page, so it lives in registry/src/robinhood-assets.ts). */
export { MULTIPLIER_REL_TOLERANCE };

/** Consecutive failed days before the one failure alert. */
export const LIST_FAILURE_ALERT_DAYS = 3;

/** Fetch timeout for the list request. */
export const LIST_FETCH_TIMEOUT_MS = 10_000;

/** Individual alerts per check; the rest are counted in one summary alert. */
export const MAX_FINDING_ALERTS_PER_CHECK = 10;

const USER_AGENT = 'pegproof-collector/1 (official token list check)';

export interface RobinhoodListCheckOptions {
  fetchFn?: typeof fetch;
  registry?: readonly RegistryRef[];
  log?: (line: string) => void;
  timeoutMs?: number;
}

export interface RobinhoodListCheckResult {
  /** skipped: already checked today. error: D1 or another unexpected failure (logged). */
  outcome: 'skipped' | 'ok' | 'failed' | 'error';
  findings: number;
  alertsQueued: number;
  error?: string;
}

interface StateRow {
  last_check_day: string;
  consecutive_failures: number;
  failure_alerted: number;
  open_findings: string;
}

interface MultiplierRow {
  address: string;
  ticker: string;
  ui_multiplier: string;
}

interface Alertable {
  fingerprint: string;
  message: string;
}

const SYNC_HINT = 'run `npm run registry:sync`';

/** A value from the list, quoted unless it is plain identifier text. */
function plain(value: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : JSON.stringify(value.slice(0, 64));
}

function findingAlert(f: RobinhoodListFinding): Alertable {
  switch (f.kind) {
    case 'new':
      return {
        fingerprint: `new:${f.address}`,
        message: `new official Robinhood token: ${f.symbol} ${f.address} — ${SYNC_HINT}`,
      };
    case 'missing':
      return {
        fingerprint: `missing:${f.address}`,
        message:
          `registry token ${f.ticker} ${f.address} is not in Robinhood's official token list. ` +
          'Check docs.robinhood.com/chain/contracts/ and review the registry entry by hand (registry:sync does not remove tokens).',
      };
    case 'inactive':
      return {
        fingerprint: `inactive:${f.address}:${f.status}`,
        message:
          `Robinhood lists registry token ${f.ticker} ${f.address} as ${plain(f.status)}, not ${ASSET_STATUS_ACTIVE}. ` +
          'Review the registry entry by hand (registry:sync does not change it).',
      };
    case 'symbol':
      return {
        fingerprint: `symbol:${f.address}:${f.listSymbol}`,
        message:
          `symbol mismatch for ${f.address}: registry ticker ${f.ticker}, Robinhood list symbol ${f.listSymbol}. ` +
          'Review by hand (registry:sync does not change it).',
      };
    case 'invalid':
      return {
        fingerprint: `invalid:${f.address}`,
        message: `Robinhood list entry ${f.address} fails the registry's string rules (${f.reason}); it will not be onboarded.`,
      };
  }
}

/** 1e18-scaled integer string -> decimal string with 18 fractional digits. */
function scaledToDecimal(scaled: string): string {
  const s = scaled.padStart(19, '0');
  return `${s.slice(0, -18)}.${s.slice(-18)}`;
}

function multiplierAlerts(
  assets: ReturnType<typeof parseRobinhoodAssets>['assets'],
  stored: readonly MultiplierRow[],
  log: (line: string) => void
): Alertable[] {
  const byAddress = new Map(assets.map((a) => [a.address, a]));
  const out: Alertable[] = [];
  for (const row of stored) {
    const address = row.address.toLowerCase();
    const listed = byAddress.get(address);
    if (!listed || !/^[0-9]+$/.test(row.ui_multiplier) || /^0+$/.test(row.ui_multiplier)) continue;
    let rel: number;
    try {
      rel = multiplierRelativeDifference(listed.currentMultiplier, row.ui_multiplier);
    } catch (e) {
      // One unrepresentable list value (more than 18 fractional digits) must not abort the daily check.
      log(`[robinhood-list] multiplier of ${address} not compared: ${errorText(e)}`);
      continue;
    }
    if (rel <= MULTIPLIER_REL_TOLERANCE) continue;
    const pending = listed.pendingMultiplier
      ? `; Robinhood also lists a pending multiplier ${listed.pendingMultiplier}`
      : '';
    out.push({
      fingerprint: `multiplier:${address}`,
      message:
        `ui multiplier differs for ${row.ticker} ${address}: Robinhood list ${listed.currentMultiplier}, ` +
        `our latest snapshot ${scaledToDecimal(row.ui_multiplier)} ` +
        `(relative difference ${rel.toExponential(1)}, tolerance ${MULTIPLIER_REL_TOLERANCE.toExponential()})${pending}`,
    });
  }
  return out;
}

async function fetchList(fetchFn: typeof fetch, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    const res = await fetchFn(ROBINHOOD_ASSETS_URL, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('response is not JSON');
    }
  } finally {
    clearTimeout(timer);
  }
}

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Plain, one line, bounded: this text goes into an alert.
  return msg.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 200);
}

/** Robinhood's multipliers for the registry tokens, as 1e18-scaled integer strings: one upsert
 * from a JSON array (json_each, so two bound parameters whatever the list length), then one
 * delete of the rows this check did not write. Never throws. */
async function storeMultipliers(
  db: D1Database,
  assets: ReturnType<typeof parseRobinhoodAssets>['assets'],
  registry: readonly RegistryRef[],
  today: string,
  log: (line: string) => void
): Promise<void> {
  try {
    const tracked = new Set(registry.map((r) => r.address.toLowerCase()));
    const rows: [string, string, string | null][] = [];
    for (const a of assets) {
      if (!tracked.has(a.address)) continue;
      try {
        rows.push([a.address, multiplierToScaled(a.currentMultiplier).toString(), a.pendingMultiplier === '' ? null : multiplierToScaled(a.pendingMultiplier).toString()]);
      } catch {
        // More than 18 fractional digits: not representable as ui_multiplier is, so not stored.
      }
    }
    await db.batch([
      db
        .prepare(
          `INSERT INTO robinhood_token_multipliers (address, current_multiplier, pending_multiplier, checked_day)
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), ?
           FROM json_each(?) WHERE true
           ON CONFLICT(address) DO UPDATE SET current_multiplier = excluded.current_multiplier,
             pending_multiplier = excluded.pending_multiplier, checked_day = excluded.checked_day`
        )
        .bind(today, JSON.stringify(rows)),
      db.prepare('DELETE FROM robinhood_token_multipliers WHERE checked_day <> ?').bind(today),
    ]);
  } catch (e) {
    log(`[robinhood-list] multiplier store failed: ${errorText(e)}`);
  }
}

export async function checkRobinhoodList(
  db: D1Database,
  nowIso: string,
  options: RobinhoodListCheckOptions = {}
): Promise<RobinhoodListCheckResult> {
  const log = options.log ?? ((line: string) => console.warn(line));
  try {
    const today = nowIso.slice(0, 10);
    const state = await db
      .prepare('SELECT last_check_day, consecutive_failures, failure_alerted, open_findings FROM robinhood_list_check WHERE id = 1')
      .first<StateRow>();
    if (state && state.last_check_day >= today) return { outcome: 'skipped', findings: 0, alertsQueued: 0 };

    const previous = new Set<string>(state ? (JSON.parse(state.open_findings) as string[]) : []);
    const fetchFn = options.fetchFn ?? fetch;
    const registry = options.registry ?? REGISTRY;

    let parsed: ReturnType<typeof parseRobinhoodAssets>;
    try {
      parsed = parseRobinhoodAssets(await fetchList(fetchFn, options.timeoutMs ?? LIST_FETCH_TIMEOUT_MS));
    } catch (e) {
      const reason = errorText(e);
      const failures = (state?.consecutive_failures ?? 0) + 1;
      let alerted = state?.failure_alerted ?? 0;
      let queued = 0;
      log(`[robinhood-list] check failed (day ${failures} in a row): ${reason}`);
      if (failures >= LIST_FAILURE_ALERT_DAYS && !alerted) {
        await queueAlert(
          db,
          'review',
          `Robinhood official token list check failed ${failures} days in a row (last error: ${reason}). ` +
            'New, removed or changed official tokens are not being detected; run `npm run registry:sync -- --dry-run` locally to compare by hand.',
          nowIso
        );
        alerted = 1;
        queued = 1;
      }
      await db
        .prepare(
          `INSERT INTO robinhood_list_check (id, last_check_day, consecutive_failures, failure_alerted, open_findings)
           VALUES (1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET last_check_day = excluded.last_check_day,
             consecutive_failures = excluded.consecutive_failures, failure_alerted = excluded.failure_alerted`
        )
        .bind(today, failures, alerted, JSON.stringify([...previous]))
        .run();
      return { outcome: 'failed', findings: 0, alertsQueued: queued, error: reason };
    }

    const stored = ((await db
      .prepare('SELECT address, ticker, ui_multiplier FROM public_token_summary WHERE ui_multiplier IS NOT NULL')
      .all<MultiplierRow>()).results ?? []);
    const current = [...diffRobinhoodAssets(parsed, registry).map(findingAlert), ...multiplierAlerts(parsed.assets, stored, log)];

    // A new official token still missing from the registry is reminded every day until the sync is
    // run: alerted once, it can otherwise sit unnoticed for days. Other findings alert once.
    const reminders = current
      .filter((a) => previous.has(a.fingerprint) && a.fingerprint.startsWith('new:'))
      .map((a) => ({ ...a, message: `still not in the registry: ${a.message}` }));
    const fresh = [...current.filter((a) => !previous.has(a.fingerprint)), ...reminders];
    const individual = fresh.slice(0, MAX_FINDING_ALERTS_PER_CHECK);
    for (const a of individual) await queueAlert(db, 'review', a.message, nowIso);
    const rest = fresh.length - individual.length;
    if (rest > 0) {
      await queueAlert(
        db,
        'review',
        `Robinhood official token list: ${rest} more finding(s) not alerted individually. Run \`npm run registry:sync -- --dry-run\` locally to see them all.`,
        nowIso
      );
    }

    await db
      .prepare(
        `INSERT INTO robinhood_list_check (id, last_check_day, consecutive_failures, failure_alerted, open_findings, last_ok_at)
         VALUES (1, ?, 0, 0, ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_check_day = excluded.last_check_day, consecutive_failures = 0,
           failure_alerted = 0, open_findings = excluded.open_findings, last_ok_at = excluded.last_ok_at`
      )
      .bind(today, JSON.stringify(current.map((a) => a.fingerprint)), nowIso)
      .run();
    if (current.length > 0) log(`[robinhood-list] ${current.length} finding(s), ${fresh.length - reminders.length} new, ${reminders.length} reminded`);
    await storeMultipliers(db, parsed.assets, registry, today, log);
    return { outcome: 'ok', findings: current.length, alertsQueued: individual.length + (rest > 0 ? 1 : 0) };
  } catch (e) {
    const reason = errorText(e);
    log(`[robinhood-list] check errored: ${reason}`);
    return { outcome: 'error', findings: 0, alertsQueued: 0, error: reason };
  }
}
