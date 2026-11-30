/**
 * Robinhood's record of use as lines under each answer: whether a power was used, how often and when,
 * with the block it was read at. A record not read, not complete or more than 2 hours old is the
 * dashed state, never "none". Pure.
 */
import type { B20View } from './b20-read.js';
import type { QuestionId } from './control.js';
import type { ControlRecordJson, UseRef } from './reads.js';
import { escapeHtml } from './render/layout.js';
import { SUPPLY_BEHIND_MS } from './stock-view.js';

export interface UseLine {
  status: 'adds' | 'unchecked';
  text: string;
  stamp: { block: number; time: string } | null;
  /** HTML under the line, outside table cells: Coinbase's seizures, or the link to the page listing
   * Robinhood's still-blocked addresses. */
  detail: string | null;
}

const ADDRESS_URL = 'https://robinhoodchain.blockscout.com/address/';
const TX_URL = 'https://robinhoodchain.blockscout.com/tx/';

const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const n = (v: number) => v.toLocaleString('en-US');
export const times = (count: number) => (count === 1 ? 'once' : `${n(count)} times`);
const plural = (count: number, one: string, many: string) => `${n(count)} ${count === 1 ? one : many}`;

function duration(a: string, b: string): string {
  const s = Math.round((Date.parse(b) - Date.parse(a)) / 1000);
  return s < 120 ? `${s} seconds` : `${Math.round(s / 60)} minutes`;
}

/** Where the record starts: the date of the registry's first event when the oldest role change listed
 * is that event (its set-up), else its block — the collector lists only the latest role changes. */
function since(r: ControlRecordJson): string {
  const oldest = r.roles.changes[r.roles.changes.length - 1];
  return oldest && oldest.at.block === r.since_block ? day(oldest.at.time) : `block ${n(r.since_block)}`;
}

/** The exact number still blocked; the list itself is capped by the collector. */
const stillBlocked = (r: ControlRecordJson) => r.blocked.still_blocked_count ?? r.blocked.still_blocked.length;

/** "The 175 blocked addresses", or "The latest 100 of 600 …" when the collector's list is capped. */
export function blockedSummary(r: ControlRecordJson): string {
  const listed = r.blocked.still_blocked.length;
  const all = stillBlocked(r);
  return listed < all ? `The latest ${n(listed)} of ${n(all)} blocked addresses` : `The ${n(all)} blocked addresses`;
}

/** Every still-blocked address the record lists, whole, each with its explorer and transaction links. */
export function renderBlockedList(r: ControlRecordJson): string {
  const items = r.blocked.still_blocked
    .map(
      (b) =>
        `<li><a class="mono" href="${ADDRESS_URL}${escapeHtml(b.account)}">${escapeHtml(b.account)}</a> since ${escapeHtml(day(b.at.time))} (<a href="${TX_URL}${escapeHtml(b.at.tx)}">transaction</a>)</li>`
    )
    .join('');
  return `<ul class="blocked-list">${items}</ul>`;
}

/** The last day's role changes to one account, joined: "MINTER_ROLE and BURNER_ROLE to 0x…". */
function lastRoleChange(r: ControlRecordJson): string {
  const [last] = r.roles.changes;
  if (!last) return '';
  const same = r.roles.changes.filter((c) => c.account === last.account && c.granted === last.granted && c.at.time.slice(0, 10) === last.at.time.slice(0, 10));
  const roles = same.map((c) => c.role).reverse().join(' and ');
  return `; last on ${day(last.at.time)}: ${roles} ${last.granted ? 'to' : 'taken from'} ${last.account}`;
}

function lines(question: QuestionId, r: ControlRecordJson, nowMs: number): UseLine[] {
  const at = { block: r.read_through_block, time: r.read_at };
  const sinceText = ` since ${since(r)}`;
  const line = (text: string, detail: string | null = null): UseLine => ({ status: 'adds', text, stamp: at, detail });
  if (question === 'freeze') {
    const p = r.paused;
    const first = p.uses[0];
    const pauseText =
      p.count === 0
        ? `Paused every token: never${sinceText}.`
        : p.count === 1 && first
          ? `Paused every token: once, on ${day(first.paused.time)}${first.unpaused ? `, for ${duration(first.paused.time, first.unpaused.time)}` : ', not unpaused since'}.`
          : `Paused every token: ${times(p.count)}; last on ${day(p.uses[p.uses.length - 1]!.paused.time)}.`;
    const b = r.blocked;
    const blockText =
      b.addresses === 0
        ? `Blocked no address${sinceText}.`
        : `Blocked ${plural(b.addresses, 'address', 'addresses')}${sinceText}, ${n(stillBlocked(r))} still blocked${b.last ? `; last on ${day(b.last.time)}` : ''}.`;
    const burns = r.burns;
    const burnStamp = { block: burns.through_block, time: burns.counted_at ?? r.read_at };
    const others = burns.other_accounts.reduce((s, o) => s + o.count, 0);
    const none = `Burns taken from a holder: none of ${n(burns.total)}${burns.since_block !== null ? ` since block ${n(burns.since_block)}` : ''}`;
    // The collector counts burns on every pass: a count more than 2 hours old is not a current "none".
    const burnsBehind = !(nowMs - Date.parse(burnStamp.time) <= SUPPLY_BEHIND_MS);
    const burnLine: UseLine =
      others > 0
        ? { status: 'unchecked', text: `Burns from other accounts: ${n(others)}, not classified yet.`, stamp: burnStamp, detail: null }
        : burnsBehind
          ? { status: 'unchecked', text: `${none} when last counted, on ${day(burnStamp.time)}; not counted since.`, stamp: burnStamp, detail: null }
          : { status: 'adds', text: `${none}.`, stamp: burnStamp, detail: null };
    // The registry does not carry these: their events are not read yet (spec, builder check).
    const notRead = (text: string): UseLine => ({ status: 'unchecked', text, stamp: null, detail: null });
    // The list lives on /robinhood/blocked, so the Freeze evidence stays short.
    const blockLine = line(blockText, b.still_blocked.length ? `<p class="ans-more"><a href="/robinhood/blocked">${escapeHtml(blockedSummary(r))}</a></p>` : null);
    return [line(pauseText), blockLine, burnLine, notRead('Pause one token: not read yet.'), notRead('Price-oracle pause: not read yet.')];
  }
  if (question === 'change') {
    const c = r.code;
    return [line(c.changes === 0 ? `Code replaced: never${sinceText}.` : `Code replaced: ${times(c.changes)}${sinceText}; last on ${day(c.last_change!.time)}.`)];
  }
  if (question === 'create') {
    const total = r.roles.granted + r.roles.revoked;
    return [line(total === 0 ? `Roles changed: never${sinceText}.` : `Roles changed ${times(total)}${sinceText}${lastRoleChange(r)}.`)];
  }
  return [];
}

const RECORDED: ReadonlySet<QuestionId> = new Set(['freeze', 'change', 'create']);

/** Why the record cannot be shown as it stands, in the words the answers use: not read in full yet,
 * or not read for longer than the supply check allows. Null when it can. Every view of the record
 * (the answers, the blocked list and its link) asks this, so none shows what another calls not read. */
export function recordNotRead(record: ControlRecordJson | null | undefined, now: Date): string | null {
  if (!record || !record.complete) return 'Record of use not read yet.';
  if (now.getTime() - Date.parse(record.read_at) > SUPPLY_BEHIND_MS) return `Record of use not read since ${day(record.read_at)}.`;
  return null;
}

export function useLines(question: QuestionId, record: ControlRecordJson | null | undefined, now: Date): UseLine[] {
  if (!RECORDED.has(question)) return [];
  const notRead = recordNotRead(record, now);
  if (notRead !== null)
    return [{ status: 'unchecked', text: notRead, stamp: record?.complete ? { block: record.read_through_block, time: record.read_at } : null, detail: null }];
  return lines(question, record!, now.getTime());
}

const BASE_ADDRESS_URL = 'https://basescan.org/address/';
const BASE_TX_URL = 'https://basescan.org/tx/';

/**
 * Coinbase's record of use, under its freeze answer: the seizures the B20 monitor read on every token
 * Coinbase made, listed or not, stamped at the monitor's block. A take on a token off its list says
 * so. No take is no line, never "none". Off with the B20 switch (view null).
 */
export function coinbaseUseLines(view: B20View | null, _now: Date): UseLine[] {
  const seized = (view?.summary?.takes ?? []).filter((t) => t.event === 'Seized');
  if (seized.length === 0) return [];
  const sorted = [...seized].sort((a, b) => a.block - b.block);
  const last = sorted[sorted.length - 1]!;
  const lastDay = day(new Date(last.block_time * 1000).toISOString());
  const off = sorted.filter((t) => !t.listed);
  const offTokens = new Set(off.map((t) => t.address)).size;
  const what = off.length === sorted.length ? 'Seized tokens not on its list' : 'Seized tokens';
  const offText = off.length > 0 && off.length < sorted.length ? `, ${times(off.length)} on ${offTokens === 1 ? 'a token' : 'tokens'} not on its list` : '';
  const text = sorted.length === 1 ? `${what} once, on ${lastDay} (${last.symbol}).` : `${what} ${times(sorted.length)}${offText}; last on ${lastDay} (${last.symbol}).`;
  const items = sorted
    .map((t) => {
      const iso = new Date(t.block_time * 1000).toISOString();
      return `<li>${escapeHtml(day(iso))}, ${iso.slice(11, 16)} UTC: ${escapeHtml(t.symbol)}${t.listed ? '' : ', not on its list,'} from <a class="mono" href="${BASE_ADDRESS_URL}${escapeHtml(t.from)}">${escapeHtml(t.from)}</a> (<a href="${BASE_TX_URL}${escapeHtml(t.tx_hash)}">transaction</a>)</li>`;
    })
    .join('');
  const detail = `<details class="ans-more"><summary>The ${plural(sorted.length, 'seizure', 'seizures')}</summary><ul>${items}</ul></details>`;
  const stamp = view?.lastBlock != null && view.cursorTime ? { block: view.lastBlock, time: view.cursorTime } : null;
  return [{ status: 'adds', text, stamp, detail }];
}

/** Ondo's and xStocks' dated record of use, read by the control-facts script: each line says the day
 * it was read and carries no proof stamp; it is a dated read, not a monitor. */
export function datedUseLines(uses: readonly { text: string; read_on: string; block: number }[] | undefined): UseLine[] {
  return (uses ?? []).map((u) => ({ status: 'adds', text: `${u.text} Read on ${u.read_on}.`, stamp: null, detail: null }));
}

export type { UseRef };
