/**
 * Robinhood's record of use, for the site JSON: how often each power of its role registry was used
 * and when, built from `control_events`, plus the burns the ledger holds, sorted by the account they
 * came from. A burn from Robinhood's own addresses, or from an account that ever held a mint or burn
 * role, is its own; a burn from any other account is listed apart and never folded into "none".
 */
import { fitAlert } from './alerts.js';
import { REGISTRY_FIRST_BLOCK, ROLE_REGISTRY, type ControlEvent } from './control-events.js';
import { CONTROL_CURSOR_KEY, CONTROL_LIVE_KEY, CONTROL_READ_AT_KEY } from './control-read.js';
import { PLATFORM_REDEMPTION_ADDRESSES, PLATFORM_TREASURY_ADDRESSES } from './registry.gen.js';

export interface UseRef {
  block: number;
  time: string;
  tx: string;
}

export interface ControlRecordJson {
  registry: string;
  since_block: number;
  read_through_block: number;
  /** When the registry was last read successfully, not when this record was built. */
  read_at: string;
  /** False until the registry's whole history has been read once. */
  complete: boolean;
  blocked: {
    events: number;
    addresses: number;
    unblocked: number;
    /** Newest first, at most STILL_BLOCKED_LISTED; `still_blocked_count` is the exact number. */
    still_blocked: { account: string; at: UseRef }[];
    still_blocked_count: number;
    last: UseRef | null;
    /** Newest first, at most DAYS_LISTED days; at most 10 transactions a day, `more` counts the rest. */
    days: { day: string; blocked: number; unblocked: number; txs: string[]; more: number }[];
  };
  paused: { count: number; uses: { paused: UseRef; unpaused: UseRef | null }[] };
  code: { changes: number; implementation: string | null; last_change: UseRef | null };
  /** `changes`: newest first, at most ROLE_CHANGES_LISTED; the counts are exact. */
  roles: { granted: number; revoked: number; changes: { role: string; account: string; granted: boolean; at: UseRef }[] };
  burns: {
    total: number;
    from_own: number;
    since_block: number | null;
    through_block: number;
    counted_on: string;
    counted_at: string;
    other_accounts: { account: string; count: number; last_block: number }[];
  };
}

/**
 * The ledger's burns by the account they came from. The whole ledger is counted on a UTC day's first
 * pass (`counted_on`); every other pass adds the rows written since `through_id`. `events` is only
 * ever inserted into and its id only grows, so a row written late with an older block is still added
 * once; the day's recount bounds any drift to a day.
 */
export interface BurnCount {
  counted_on: string;
  counted_at: string;
  through_block: number;
  /** The highest `events.id` counted; absent in a count stored before it was kept, which recounts. */
  through_id?: number;
  rows: { from_addr: string; n: number; first_block: number; last_block: number }[];
}

/** Pure. Adds rows of new burns to a count, one row per account (compared in lower case). */
export function addBurns(rows: BurnCount['rows'], added: BurnCount['rows']): BurnCount['rows'] {
  const out = new Map(rows.map((r) => [r.from_addr.toLowerCase(), { ...r }]));
  for (const a of added) {
    const key = a.from_addr.toLowerCase();
    const r = out.get(key);
    if (!r) out.set(key, { ...a });
    else out.set(key, { from_addr: r.from_addr, n: r.n + a.n, first_block: Math.min(r.first_block, a.first_block), last_block: Math.max(r.last_block, a.last_block) });
  }
  return [...out.values()];
}

const BURNS_KEY = 'control_burns';
/** The other accounts already alerted, so each rings once, not every day. */
const BURN_ALERTED_KEY = 'control_burn_alerted';
/** Accounts that may burn their own balance as part of Robinhood's issuance. */
const MINT_BURN_ROLES = new Set(['MINTER_ROLE', 'BURNER_ROLE', 'ADMIN_BURNER_ROLE']);
const DAY_TXS = 10;
// The record lives in the one site-snapshot row: its lists stay bounded whatever the registry does.
const STILL_BLOCKED_LISTED = 500;
const DAYS_LISTED = 60;
const ROLE_CHANGES_LISTED = 50;

const ref = (e: ControlEvent): UseRef => ({ block: e.block, time: e.ts, tx: e.tx_hash });

/** Pure. `rows` in any order; `own` is Robinhood's issuance and redemption addresses. */
export function buildControlRecord(
  rows: readonly ControlEvent[],
  burns: BurnCount,
  own: ReadonlySet<string>,
  meta: { cursor: number; live: boolean; readAt: string }
): ControlRecordJson {
  const events = [...rows].sort((a, b) => a.block - b.block || a.log_index - b.log_index);

  const blockedNow = new Map<string, ControlEvent>();
  const everBlocked = new Set<string>();
  const days = new Map<string, { day: string; blocked: number; unblocked: number; txs: string[]; more: number; seen: Set<string> }>();
  let blockEvents = 0;
  let unblocked = 0;
  let lastBlock: ControlEvent | null = null;
  const pauses: { paused: UseRef; unpaused: UseRef | null }[] = [];
  let implementation: string | null = null;
  let codeChanges = 0;
  let lastChange: UseRef | null = null;
  let granted = 0;
  let revoked = 0;
  const roleChanges: ControlRecordJson['roles']['changes'] = [];
  const burnRoleHolders = new Set<string>();

  for (const e of events) {
    if (e.event === 'Blocked' || e.event === 'Unblocked') {
      const day = e.ts.slice(0, 10);
      const d = days.get(day) ?? { day, blocked: 0, unblocked: 0, txs: [], more: 0, seen: new Set<string>() };
      if (e.event === 'Blocked') d.blocked++;
      else d.unblocked++;
      // One transaction can block many accounts: count it once.
      if (!d.seen.has(e.tx_hash)) {
        d.seen.add(e.tx_hash);
        if (d.txs.length < DAY_TXS) d.txs.push(e.tx_hash);
        else d.more++;
      }
      days.set(day, d);
    }
    switch (e.event) {
      case 'Blocked':
        blockEvents++;
        everBlocked.add(e.account!);
        // Re-inserted so the map's order is the order of the latest block.
        blockedNow.delete(e.account!);
        blockedNow.set(e.account!, e);
        lastBlock = e;
        break;
      case 'Unblocked':
        unblocked++;
        blockedNow.delete(e.account!);
        break;
      case 'Paused':
        pauses.push({ paused: ref(e), unpaused: null });
        break;
      case 'Unpaused': {
        // The registry starts paused: an unpause with no open pause is the start, not a use.
        const open = pauses[pauses.length - 1];
        if (open && open.unpaused === null) open.unpaused = ref(e);
        break;
      }
      case 'Upgraded':
        if (implementation !== null && e.account !== implementation) {
          codeChanges++;
          lastChange = ref(e);
        }
        implementation = e.account;
        break;
      case 'RoleGranted':
      case 'RoleRevoked':
        if (e.event === 'RoleGranted') {
          granted++;
          if (e.role && MINT_BURN_ROLES.has(e.role) && e.account) burnRoleHolders.add(e.account);
        } else revoked++;
        roleChanges.push({ role: e.role ?? '', account: e.account ?? '', granted: e.event === 'RoleGranted', at: ref(e) });
        break;
    }
  }

  const isOwn = (a: string) => own.has(a) || burnRoleHolders.has(a);
  const total = burns.rows.reduce((s, r) => s + r.n, 0);
  const others = burns.rows.filter((r) => !isOwn(r.from_addr.toLowerCase()));
  const stillBlocked = [...blockedNow].map(([account, e]) => ({ account, at: ref(e) })).reverse();

  return {
    registry: ROLE_REGISTRY,
    since_block: REGISTRY_FIRST_BLOCK,
    read_through_block: meta.cursor,
    read_at: meta.readAt,
    complete: meta.live,
    blocked: {
      events: blockEvents,
      addresses: everBlocked.size,
      unblocked,
      still_blocked: stillBlocked.slice(0, STILL_BLOCKED_LISTED),
      still_blocked_count: stillBlocked.length,
      last: lastBlock ? ref(lastBlock) : null,
      days: [...days.values()]
        .sort((a, b) => b.day.localeCompare(a.day))
        .slice(0, DAYS_LISTED)
        .map(({ seen: _seen, ...d }) => d),
    },
    paused: { count: pauses.length, uses: pauses },
    code: { changes: codeChanges, implementation, last_change: lastChange },
    roles: { granted, revoked, changes: roleChanges.reverse().slice(0, ROLE_CHANGES_LISTED) },
    burns: {
      total,
      from_own: total - others.reduce((s, r) => s + r.n, 0),
      since_block: burns.rows.length ? Math.min(...burns.rows.map((r) => r.first_block)) : null,
      through_block: burns.through_block,
      counted_on: burns.counted_on,
      counted_at: burns.counted_at,
      other_accounts: others.map((r) => ({ account: r.from_addr.toLowerCase(), count: r.n, last_block: r.last_block })),
    },
  };
}

const parseList = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.map((a) => String(a).toLowerCase()) : [];
  } catch {
    return [];
  }
};

const metaWrite = (db: D1Database, key: string, value: string) =>
  db.prepare('INSERT INTO collector_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);

/**
 * The record for the site JSON, or null until the registry has been read, and the writes it needs
 * (the burn count, an alert), handed back for the materializer's final batch. One round trip on every
 * pass; once read, one batch of reads more, which also counts the burns written since the last pass
 * (the whole ledger on a UTC day's first pass).
 */
export async function readControlRecord(
  db: D1Database,
  nowIso: string,
  cursorBlock: number
): Promise<{ record: ControlRecordJson | null; writes: D1PreparedStatement[] }> {
  const metaRows =
    (await db
      .prepare('SELECT key, value FROM collector_meta WHERE key IN (?, ?, ?, ?, ?)')
      .bind(CONTROL_CURSOR_KEY, CONTROL_LIVE_KEY, CONTROL_READ_AT_KEY, BURNS_KEY, BURN_ALERTED_KEY)
      .all<{ key: string; value: string }>()).results ?? [];
  const meta = new Map(metaRows.map((r) => [r.key, r.value]));
  const cursor = meta.get(CONTROL_CURSOR_KEY);
  const readAt = meta.get(CONTROL_READ_AT_KEY);
  if (cursor === undefined || readAt === undefined) return { record: null, writes: [] };
  const live = meta.get(CONTROL_LIVE_KEY) === '1';
  const writes: D1PreparedStatement[] = [];

  // The ledger's burns by sender: the whole ledger on a UTC day's first pass, else the rows written
  // since the last count (a range of the primary key). One batch is one snapshot, so the highest id
  // read and the rows counted agree.
  const day = nowIso.slice(0, 10);
  const stored = meta.has(BURNS_KEY) ? (JSON.parse(meta.get(BURNS_KEY)!) as BurnCount) : null;
  const recount = !stored || stored.counted_on !== day || !stored.counted_at || typeof stored.through_id !== 'number';
  const burnSql = "SELECT from_addr, COUNT(*) AS n, MIN(block) AS first_block, MAX(block) AS last_block FROM events WHERE kind = 'burn'";

  const [eventsRes, tokensRes, maxIdRes, burnsRes] = await db.batch([
    db.prepare('SELECT tx_hash, log_index, block, ts, contract, event, role, account, sender FROM control_events ORDER BY block, log_index'),
    db.prepare('SELECT treasury_addresses, redemption_addresses FROM tokens'),
    db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM events'),
    recount ? db.prepare(`${burnSql} GROUP BY from_addr`) : db.prepare(`${burnSql} AND id > ? GROUP BY from_addr`).bind(stored!.through_id!),
  ]);
  const rows = (eventsRes?.results ?? []) as ControlEvent[];
  const tokens = (tokensRes?.results ?? []) as { treasury_addresses: string; redemption_addresses: string | null }[];
  const own = new Set<string>([
    ...PLATFORM_REDEMPTION_ADDRESSES.map((a) => a.toLowerCase()),
    ...PLATFORM_TREASURY_ADDRESSES.map((a) => a.toLowerCase()),
    ...tokens.flatMap((t) => [...parseList(t.treasury_addresses), ...parseList(t.redemption_addresses)]),
  ]);

  const counted = (burnsRes?.results ?? []) as BurnCount['rows'];
  const burns: BurnCount = {
    counted_on: recount ? day : stored!.counted_on,
    counted_at: nowIso,
    through_block: cursorBlock,
    through_id: Number((maxIdRes?.results?.[0] as { max_id: number } | undefined)?.max_id ?? 0),
    rows: recount ? counted : addBurns(stored!.rows, counted),
  };
  writes.push(metaWrite(db, BURNS_KEY, JSON.stringify(burns)));

  const record = buildControlRecord(rows, burns, own, { cursor: Number(cursor), live, readAt });

  // Once the record is live, an account outside Robinhood's own rings once, when first seen.
  const alerted = new Set(parseList(meta.get(BURN_ALERTED_KEY)));
  const fresh = record.burns.other_accounts.filter((o) => !alerted.has(o.account));
  if (live && fresh.length > 0) {
    const list = fresh.map((o) => `${o.account} (${o.count}, last at block ${o.last_block})`).join(', ');
    writes.push(
      db
        .prepare("INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, 'review', ?, 0, 'control_burn_other', NULL)")
        .bind(nowIso, fitAlert(`Robinhood burns from accounts outside its own addresses, not classified yet: ${list}`)),
      metaWrite(db, BURN_ALERTED_KEY, JSON.stringify([...alerted, ...fresh.map((o) => o.account)]))
    );
  }
  return { record, writes };
}
