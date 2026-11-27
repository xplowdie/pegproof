/**
 * The gate summary: one Markdown row per token, Aave's collateral tokens first. Figures only, with no
 * comparison against anyone's published limits.
 */
import type { CheckName } from './all-checks.js';

export const RESERVES_LINE = 'On-chain issuance facts only; pegproof does not see the shares held by the custodian.';

export interface SummaryRow {
  symbol: string;
  address: string;
  aave: boolean;
  decimals: number;
  checks: Record<CheckName, unknown>;
}

const group = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** A raw amount in whole tokens, grouped, without trailing zero decimals. */
function tokens(raw: string, decimals: number): string {
  const v = BigInt(raw || '0');
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const unit = 10n ** BigInt(decimals);
  const frac = (abs % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${group(abs / unit)}${frac ? '.' + frac : ''}`;
}

const hours = (s: number) => (s % 3600 === 0 ? `${s / 3600} h` : `${s} s`);
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

function row(r: SummaryRow): string {
  const c = r.checks as any;
  const supply = `${c.supply.status} (diff ${tokens(c.supply.diff, r.decimals)})`;
  const mintPath = `${c.mint_path.without_created.length} of ${c.mint_path.mints}`;
  const allowance =
    (c.allowance.callers as any[])
      .filter((k) => k.caller !== 'unknown')
      .map((k) => `${short(k.caller)}: ${tokens(k.amount, r.decimals)} / ${hours(k.interval_s)}, up to ${tokens(k.max_per_window, r.decimals)} per ${hours(k.interval_s)}${k.removed ? ' (removed)' : ''}`)
      .join('; ') || 'none configured';
  const holders: string[] = c.roles.token.holders.MINT_ROLE ?? [];
  const minters = holders.length ? `${holders.length}: ${holders.map(short).join(', ')}` : '0';
  const updates = c.multiplier.updates as any[];
  const unannounced = `${updates.filter((u) => u.announcement === null).length} of ${updates.length}`;
  const pending = c.multiplier.pending ? `, pending from ${new Date(c.multiplier.pending.effective_at * 1000).toISOString().slice(0, 10)}` : '';
  return `| ${r.symbol}${r.aave ? ' (Aave)' : ''} | ${supply} | ${mintPath} | ${allowance} | ${minters} | ${unannounced}${pending} | ${(c.admin as unknown[]).length} |`;
}

export function renderSummary(rows: readonly SummaryRow[], atBlock: number, atTime: string): string {
  const sorted = [...rows].sort((a, b) => Number(b.aave) - Number(a.aave) || a.symbol.localeCompare(b.symbol));
  return [
    '# B20 monitor: gate summary',
    '',
    `As of Base block ${group(BigInt(atBlock))} (${atTime}).`,
    '',
    '| Token | Supply vs mint/burn history | Mints without Created | Mint allowance per caller | MINT_ROLE holders | Multiplier changes without an announcement | Administrative events |',
    '|---|---|---|---|---|---|---|',
    ...sorted.map(row),
    '',
    RESERVES_LINE,
    '',
  ].join('\n');
}
