/**
 * How much Coinbase's minters can mint now, next to the most they ever minted in a day: the line in
 * the stock page's Coinbase fold and the sentence under "Who mints"
 * on /coinbase. Plain text: the callers escape it. The copy assumes 24-hour intervals, as every
 * configured one is (86400 s).
 */
import type { B20AllowanceNow, B20PublicToken } from '../../../b20/src/core/public-summary.js';
import { formatAmount, formatBlockCount, truncateAddress } from './format.js';
import { formatUtc } from './layout.js';

const CLOSE = 'Up to twice the allowance can be minted within one 24-hour window; the admin can refill it at once';

/** The most this caller minted in any 24 hours, and its share of the configured allowance; null when
 * no allowance check names it with a configured amount (the `unknown` caller has amount 0). */
function observedOf(t: B20PublicToken, caller: string): { raw: bigint; share: bigint; pct: number } | null {
  const row = t.allowance?.callers.find((c) => c.caller.toLowerCase() === caller.toLowerCase() && c.amount !== '0');
  if (!row) return null;
  const raw = BigInt(row.observed_max_window);
  const share = (raw * 1_000_000n) / BigInt(row.amount);
  return { raw, share, pct: Math.round(Number(share) / 10_000) };
}

function minterSentence(t: B20PublicToken, n: B20AllowanceNow, named: boolean): string {
  const max = formatAmount(n.max, t.decimals);
  const read = `(read at Base block ${formatBlockCount(n.block)}, ${formatUtc(n.block_time * 1000)})`;
  const now = n.available === n.max ? ', all' : `; ${formatAmount(n.available, t.decimals)}`;
  const head = `${max} ${t.symbol} per 24 hours${now} of it available now ${read}.`;
  const o = observedOf(t, n.caller);
  const most = o ? ` The most minted in any 24 hours so far: ${formatAmount(o.raw, t.decimals)} (${o.pct}%).` : '';
  return `${named ? `Minter ${truncateAddress(n.caller)}: ` : ''}${head}${most}`;
}

/** The fold's line, without its final period (the fold adds it); "not read yet" before the first read
 * or in a summary built before allowance_now existed. */
export function allowanceSentence(t: B20PublicToken): string {
  const reads = t.allowance_now ?? [];
  if (reads.length === 0) return 'not read yet';
  return `${reads.map((n) => minterSentence(t, n, reads.length > 1)).join(' ')} ${CLOSE}`;
}

/** One sentence across the tokens that have a read: how many have every minter's full allowance
 * available, and the largest share of an allowance ever minted in a day among them. Null without a read. */
export function allowanceAcross(tokens: readonly B20PublicToken[]): string | null {
  const read = tokens.filter((t) => (t.allowance_now ?? []).length > 0);
  if (read.length === 0) return null;
  const full = read.filter((t) => t.allowance_now!.every((n) => n.available === n.max)).length;
  let best: { share: bigint; pct: number; symbol: string } | null = null;
  for (const t of read)
    for (const n of t.allowance_now!) {
      const o = observedOf(t, n.caller);
      if (o && (!best || o.share > best.share)) best = { share: o.share, pct: o.pct, symbol: t.symbol };
    }
  const counted = `Across the ${read.length} ${read.length === 1 ? 'token' : 'tokens'}, ${full === 1 ? '1 has its' : `${full} have their`} full allowance available now`;
  return best ? `${counted}; the most minted in any 24 hours so far is ${best.pct}% of the allowance (${best.symbol}).` : `${counted}.`;
}
