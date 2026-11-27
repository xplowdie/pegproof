/**
 * The overview's equation and key figures, every one from a read the page already makes or from
 * compiled data (spec 2026-11-17): no new D1 statement. Each is true by construction: "issuers
 * compared" counts the rows shown, not issuers whose contracts are read.
 */
import type { B20View } from './b20-read.js';
import type { Comparison, ControlRow } from './comparison.js';
import { OPEN_QUESTIONS } from './curated.gen.js';
import type { OpenQuestion } from './open-questions.js';
import type { Status } from './render/status.js';
import { REGISTRY } from './registry.gen.js';
import { listsTable } from './stock-lists.js';
import { stockIndex } from './stocks.js';
import { catalogueLookAlikes } from './this-week.js';

export interface HomeFigures {
  /** `total` is the tokens on-chain (the registry); `pending` those with no comparison yet. `time`
   * and `blocks` are the full-history check's own (its oldest check, the span of blocks compared),
   * never the snapshot's; `blocks` is null in site JSON that does not carry the span. */
  equation: { status: Status; total: number; match: number; mismatch: number; pending: number; loading: number; blocks: { from: number; to: number } | null; time: string | null } | null;
  issuers: { shown: number; read: number };
  stocks: { total: number; every: { count: number; label: string } };
  copycats: { total: number; week: number };
  open: number;
}

const WEEK_DAYS = 7;

// The compiled lists do not change within an isolate; with the B20 switch on, Coinbase's list can.
let everyOff: { count: number; label: string } | null = null;
function onEvery(b20: B20View | null): { count: number; label: string } {
  if (b20 === null && everyOff) return everyOff;
  const every = listsTable(stockIndex(), b20).overlaps.find((o) => o.id === 'every')!;
  const out = { count: every.count, label: every.label.toLowerCase() };
  if (b20 === null) everyOff = out;
  return out;
}

export function homeFigures(cmp: Comparison, rows: readonly ControlRow[], now: Date, questions: readonly OpenQuestion[] = OPEN_QUESTIONS, tokens: number = REGISTRY.length): HomeFigures {
  const snap = cmp.data.snapshot;
  const h = snap?.history;
  const equation =
    snap && h && h.total > 0
      ? {
          // The proofs cover the tokens that have a history row; a token listed since the last hourly
          // pass has none yet, so "=" needs every registry token to match, not every proof.
          status: (h.mismatch > 0 ? 'differs' : h.match === tokens ? 'adds' : 'unchecked') as Status,
          total: tokens,
          match: h.match,
          mismatch: h.mismatch,
          // A token still loading its history since launch is neither a difference nor "not checked yet".
          pending: Math.max(0, tokens - h.match - h.mismatch - (h.loading ?? 0)),
          loading: h.loading ?? 0,
          blocks: h.oldest_snap_block != null && h.newest_snap_block != null ? { from: h.oldest_snap_block, to: h.newest_snap_block } : null,
          time: h.oldest_checked_at ?? h.checked_at,
        }
      : null;
  const from = new Date(now.getTime() - (WEEK_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  const lookAlikes = catalogueLookAlikes();
  return {
    equation,
    // Read: at least one design answer came from the contracts (a row of four 'not read yet' does not count).
    issuers: { shown: rows.length, read: rows.filter((r) => r.slices?.some((s) => s.question !== 'supply' && s.mark !== 'grey')).length },
    // Stocks on a published list (as /compare counts them): bStocks' tokens found on chain are no list.
    stocks: { total: [...stockIndex().values()].filter((s) => s.tokens.some((t) => t.basis !== 'found-on-chain')).length, every: onEvery(cmp.b20) },
    copycats: { total: lookAlikes.length, week: lookAlikes.filter((l) => l.first_seen >= from && l.first_seen <= today).length },
    open: questions.filter((q) => q.state === 'open' && (cmp.b20 !== null || q.issuer !== 'coinbase')).length,
  };
}
