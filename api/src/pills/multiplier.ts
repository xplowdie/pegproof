/**
 * The Multiplier rule at render, for Robinhood: the reader's events through Plan 2's engine against
 * the curated corporate actions. Nothing colours the pill while the reader is off, failed, capped or
 * more than an hour behind; those say why in words instead.
 */
import { multiplierVerdict, type ChangeVerdict, type TokenMultiplierVerdict } from '../../../registry/src/multiplier-verdict.js';
import { CORPORATE_ACTIONS } from '../curated.gen.js';
import type { CorporateActionsFile } from '../../../registry/src/corporate-actions.js';
import type { MultiplierRead } from '../mult-read.js';
import { formatUtc } from '../render/layout.js';
import type { PillAsOf, PillItem } from '../pills.js';

/** A monitor whose cursor is older than this is behind, and says so. */
export const MONITOR_BEHIND_MS = 3_600_000;

export interface MultiplierInput {
  /** null: nothing to colour (see `note`). */
  verdicts: TokenMultiplierVerdict[] | null;
  note: string | null;
  asOf: PillAsOf;
}

/** null when the pill is switched off (MULTIPLIER_PILL not "1" or no binding). */
/** The note of a pill whose rule threw (a calendar gap the validator did not catch): grey, never a 500. */
export const RULE_NOT_APPLIED = 'the Multiplier rule could not be applied';

export function robinhoodMultiplierVerdicts(read: MultiplierRead | null, now: Date, file: CorporateActionsFile = CORPORATE_ACTIONS): MultiplierInput | null {
  if (read === null) return null;
  const asOf: PillAsOf = read.lastBlock !== null && read.cursorTime ? { kind: 'cursor', block: read.lastBlock, time: read.cursorTime } : null;
  if (read.events === null || !read.cursorTime) return { verdicts: null, note: 'multiplier reader not available', asOf };
  if (now.getTime() - Date.parse(read.cursorTime) > MONITOR_BEHIND_MS) {
    return { verdicts: null, note: `reader behind since ${formatUtc(read.cursorTime)}`, asOf };
  }
  try {
    return { verdicts: multiplierVerdict(read.events, file, Math.floor(now.getTime() / 1000)), note: null, asOf };
  } catch (e) {
    console.warn(`multiplier rule: ${(e as Error).message}`);
    return { verdicts: null, note: RULE_NOT_APPLIED, asOf };
  }
}

/** "×3", "×1.0123": the change as a factor of the value before it. */
export function multiplierFactor(from: string | null, to: string): string {
  if (from === null || BigInt(from) === 0n) return `set to ${to}`;
  // Twelve digits in integers, then rounded to six for reading: 2.9999999997 reads ×3.
  const ratio = Number((BigInt(to) * 10n ** 12n) / BigInt(from)) / 1e12;
  return `×${ratio.toFixed(6).replace(/\.?0+$/, '')}`;
}

/** "to ×3" for a change, "to 1.5" for a first value (multiplierFactor's "set to …"). */
function factorWords(from: string | null, to: string): string {
  const f = multiplierFactor(from, to);
  return f.startsWith('set to ') ? f.slice(4) : `to ${f}`;
}

/**
 * What the Multiplier pill measures against, for every issuer: the rule in the engine
 * (registry/src/multiplier-verdict.ts), in words. 'fifth' is DIVIDEND_SESSIONS_AFTER_PAY.
 */
export const MULTIPLIER_BASIS =
  "corporate actions from company filings, fund sponsors' notices and exchange notices: a split takes effect at the start of the first split-adjusted US session, a dividend between its declaration and the fifth US trading session after it is paid, a fund distribution between the US trading session before its ex-date and the fifth US trading session after it is paid (their size is not checked)";

/** The reasons in plain words, for the home page. */
const REASON_PLAIN: Record<string, string> = {
  split_ratio_differs: 'the ratio differs from the split',
  split_date_differs: "outside the split's dates",
  no_action_found: 'no dividend or split found for it',
  no_entry_yet: 'not matched to a dividend or split yet',
};

const REASON_TEXT: Record<string, string> = {
  split_ratio_differs: 'the ratio differs from the split',
  split_date_differs: "outside the split's window",
  no_action_found: 'no corporate action found for it',
  no_entry_yet: 'no corporate-action entry yet',
};

function sourceOf(actionId: string | null): string | null {
  if (!actionId) return null;
  const a = CORPORATE_ACTIONS.actions.find((x) => x.id === actionId);
  return a?.sources.find((s) => s.kind === 'primary')?.url ?? null;
}

/** One red or open change as a pill item; green and pending changes are not items. */
export function changeItem(c: ChangeVerdict, symbol: string): PillItem | null {
  if (c.state !== 'red' && c.state !== 'open') return null;
  const day = new Date(c.effective_at * 1000).toISOString().slice(0, 10);
  const reverted = c.reverted_at !== null ? `, reverted on ${new Date(c.reverted_at * 1000).toISOString().slice(0, 10)}` : '';
  return {
    token: c.token.toLowerCase(),
    symbol,
    state: c.state,
    text: `multiplier ${multiplierFactor(c.from, c.to)} on ${day}: ${REASON_TEXT[c.reason] ?? c.reason}${reverted}`,
    plain:
      c.state === 'red'
        ? `set ${symbol}'s multiplier ${factorWords(c.from, c.to)} on ${day}, ${REASON_PLAIN[c.reason] ?? c.reason}${c.reverted_at !== null ? ', then set it back' : ''}`
        : `changed ${symbol}'s multiplier (${multiplierFactor(c.from, c.to)}) on ${day}; ${REASON_PLAIN[c.reason] ?? c.reason}`,
    txs: c.txs.map((t) => t.tx_hash),
    since: c.state === 'open' ? day : null,
    day,
    actions: [],
    source: sourceOf(c.action_id),
  };
}
