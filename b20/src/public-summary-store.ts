/**
 * Keeps b20_public_summary: one statement on a tick with nothing new, a rebuild when checks ran, the
 * list check moved to another day, or the row is missing.
 */
import { buildPublicSummary, type B20AllowanceNow, type PublicSummaryInputs } from './core/public-summary.js';
import { ALLOWANCE_STATE_SQL, type AllowanceRow } from './allowance.js';
import { latestStates } from './state.js';
import { ROLE_IDS } from './core/abi.js';
import { buildUses, USE_EVENTS, type B20Use, type UseLogRow } from './core/uses.js';

const USE_EVENTS_IN = USE_EVENTS.map((e) => `'${e}'`).join(', ');
/** Both read the control logs through their partial index (the planner would otherwise scan the log table),
 * without the tokens off Coinbase's list: their setups are frequent and the record does not list them, so they
 * must not start rebuilds either. */
const USES_WHERE = `event IN (${USE_EVENTS_IN}) AND subject NOT IN (SELECT address FROM b20_off_list)`;
export const CONTROL_ID_SQL = `SELECT MAX(id) FROM b20_logs INDEXED BY idx_b20_logs_control_subject WHERE ${USES_WHERE}`;
export const USES_SQL = `SELECT id, block, block_time, tx_hash, log_index, event, args, tx_from, subject
  FROM b20_logs INDEXED BY idx_b20_logs_control_subject WHERE ${USES_WHERE} ORDER BY block, log_index`;

/**
 * Takes that count as Coinbase's: a Seized or BurnedBlocked on a listed token (its contract lets only
 * its seize role do that), or on an off-list token when the caller holds the admin or seize role on a
 * listed token; the creator rule alone could reach tokens Coinbase does not administer. A take stays
 * when its token is listed later. Shared by the rebuild check and the read, so the two counts agree.
 */
const TAKES_FROM = `FROM b20_logs l JOIN b20_tokens t ON t.address = l.address
  WHERE l.event IN ('Seized', 'BurnedBlocked')
    AND (l.address NOT IN (SELECT address FROM b20_off_list)
      OR lower(json_extract(l.args, '$.caller')) IN (
        SELECT lower(json_extract(g.args, '$.account')) FROM b20_logs g
         WHERE g.event = 'RoleGranted'
           AND g.address IN (SELECT address FROM b20_tokens WHERE address NOT IN (SELECT address FROM b20_off_list))
           AND lower(json_extract(g.args, '$.role')) IN ('${ROLE_IDS.DEFAULT_ADMIN_ROLE}', '${ROLE_IDS.SEIZE_ROLE}')))`;

/** Returns whether it wrote the row. */
export async function storePublicSummary(db: D1Database, checked: number, nowIso: string, force = false): Promise<boolean> {
  const head = await db
    .prepare(
      `SELECT (SELECT list_day FROM b20_public_summary WHERE id = 1) AS built_day,
              (SELECT COUNT(*) FROM b20_public_summary) AS rows,
              (SELECT last_check_day FROM b20_list_check WHERE id = 1) AS list_day,
              (SELECT takes FROM b20_public_summary_inputs WHERE id = 1) AS built_takes,
              (SELECT COUNT(*) ${TAKES_FROM}) AS takes,
              (SELECT control_id FROM b20_public_summary_inputs WHERE id = 1) AS built_control_id,
              (SELECT list_day FROM b20_public_summary_inputs WHERE id = 1) AS uses_day,
              (${CONTROL_ID_SQL}) AS control_id`
    )
    .first<{ built_day: string | null; rows: number; list_day: string | null; built_takes: number | null; takes: number; built_control_id: number | null; uses_day: string | null; control_id: number | null }>();
  // Off-list tokens run no checks and a take changes no check, so a new take must itself start a rebuild;
  // a new control log changes no check either, and starts one too.
  // `force`: an allowance read worth publishing (allowance.ts), or a rebuild a failed tick still owes.
  if (checked === 0 && !force && head && head.rows > 0 && head.built_day === head.list_day && (head.built_takes ?? 0) === head.takes && (head.built_control_id ?? null) === (head.control_id ?? null)) return false;

  const tokens = (await db
    .prepare(
      `SELECT address, symbol, name, decimals, isin, aave, first_mint_date, listed_multiplier, backfilled_to, backfill_target
         FROM b20_tokens WHERE address NOT IN (SELECT address FROM b20_off_list) ORDER BY address`
    )
    .all<PublicSummaryInputs['tokens'][number]>()).results ?? [];
  // The admin check's count, not its body (PublicSummaryInputs.checks): stored as {"events": N} (run-checks storedResult);
  // a row from before that holds the list, whose length is read here (the lists alone passed D1's 50 MB response limit).
  const checks = (await db
    .prepare(
      `SELECT address, check_name, as_of_block,
              CASE WHEN check_name = 'admin' THEN NULL ELSE result END AS result,
              CASE WHEN check_name = 'admin' THEN COALESCE(json_extract(result, '$.events'), json_array_length(result)) END AS items
         FROM b20_checks`
    )
    .all<PublicSummaryInputs['checks'][number]>()).results ?? [];
  const states = await latestStates(db);
  const multiplierLogs = (await db
    .prepare("SELECT address, tx_hash, log_index, block_time, event FROM b20_logs WHERE event IN ('UIMultiplierUpdated', 'UIMultiplierUpdateCancelled', 'MultiplierUpdated')")
    .all<PublicSummaryInputs['multiplierLogs'][number]>()).results ?? [];
  const list = await db.prepare('SELECT last_check_day, last_ok_at, tokens FROM b20_list_check WHERE id = 1').first<NonNullable<PublicSummaryInputs['list']>>();

  const offList = new Set(((await db.prepare('SELECT address FROM b20_off_list').all<{ address: string }>()).results ?? []).map((r) => r.address));
  const takes = (await db
    .prepare(
      `SELECT l.address, t.symbol, l.event, l.block, l.block_time, l.tx_hash, l.args
       ${TAKES_FROM} ORDER BY l.block, l.log_index`
    )
    .all<NonNullable<PublicSummaryInputs['takes']>[number]>()).results ?? [];
  const allowanceNow = new Map<string, B20AllowanceNow[]>();
  for (const { token, ...read } of (await db.prepare(ALLOWANCE_STATE_SQL).all<AllowanceRow>()).results ?? []) {
    allowanceNow.set(token, [...(allowanceNow.get(token) ?? []), read]);
  }
  // The record changes only with a new control log or a new listed set (a new list day): otherwise the
  // stored one stands, and the ~8,000 control logs are not read again.
  const stored =
    head && head.control_id !== null && head.built_control_id === head.control_id && head.uses_day === head.list_day
      ? await db.prepare('SELECT uses FROM b20_public_summary_inputs WHERE id = 1').first<{ uses: string }>()
      : null;
  let uses: B20Use[];
  let usesThroughId: number | null;
  if (stored) {
    uses = JSON.parse(stored.uses) as B20Use[];
    usesThroughId = head!.control_id;
  } else {
    const useRows = (await db.prepare(USES_SQL).all<UseLogRow>()).results ?? [];
    uses = buildUses(useRows, new Map(tokens.map((t) => [t.address.toLowerCase(), t.symbol])));
    usesThroughId = useRows.reduce<number | null>((m, r) => (m === null || r.id > m ? r.id : m), null);
  }
  const summary = buildPublicSummary({
    tokens,
    checks,
    totalSupply: new Map([...states].map(([address, s]) => [address, s.total_supply])),
    multiplierLogs,
    list: list ?? null,
    builtAt: nowIso,
    offList,
    takes,
    allowanceNow,
    uses,
    usesThroughId,
  });
  const listDay = list?.last_check_day ?? null;
  await db.batch([
    db
      .prepare(
        `INSERT INTO b20_public_summary (id, json, list_day, built_at) VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET json = ?1, list_day = ?2, built_at = ?3`
      )
      .bind(JSON.stringify(summary), listDay, nowIso),
    db
      .prepare(
        `INSERT INTO b20_public_summary_inputs (id, takes, control_id, list_day, uses) VALUES (1, ?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET takes = ?1, control_id = ?2, list_day = ?3, uses = ?4`
      )
      .bind(summary.takes.length, usesThroughId, listDay, JSON.stringify(uses)),
  ]);
  return true;
}
