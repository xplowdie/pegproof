/**
 * The issuer row the comparison builds (comparison.ts) and the helpers the pages share: how fresh a
 * check is, and a value in dollars. The old /compare page that lived here was replaced by the
 * issuers' lists (render/compare-page.ts, 2026-11-17).
 */
import type { IssuerId, PillName } from '../pill-types.js';
import type { Pill, PillAsOf } from '../pills.js';
import { formatUtc } from './layout.js';

/** A monitor whose cursor is older than this says it is behind (spec, "As of" on every row). */
export const BEHIND_MS = 3_600_000;

export interface IssuerRow {
  id: IssuerId;
  name: string;
  /** Chains and, where shown, the token count: "Robinhood Chain, 203 tokens". */
  where: string;
  pills: Record<PillName, Pill>;
  /** The chain its transactions link to. */
  chainId: number;
  /** One line on who controls minting, from the issuer's facts. */
  control: string | null;
  value: { usd: number; source: string; day: string } | null;
  asOf: PillAsOf;
  page: string;
}

/** "checked up to block X, N min ago", the monitor behind in words, or the facts' day. */
export function freshnessText(a: PillAsOf, now: Date): string {
  if (a === null) return 'not checked yet';
  if (a.kind === 'facts') return `facts read on ${a.day}`;
  if (a.kind === 'day') return `list checked on ${a.day}`;
  const block = a.block.toLocaleString('en-US');
  const age = now.getTime() - Date.parse(a.time);
  if (age > BEHIND_MS) return `checked up to block ${block} at ${formatUtc(a.time)}; the monitor is behind`;
  const min = Math.floor(age / 60_000);
  return `checked up to block ${block}, ${min < 1 ? 'just now' : `${min} min ago`}`;
}

export function money(usd: number): string {
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${Math.round(usd / 1e6).toLocaleString('en-US')}M`;
  return `$${Math.round(usd).toLocaleString('en-US')}`;
}
