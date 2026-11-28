/**
 * Number, date and small shared page parts for the human pages. Token amounts are bigint TEXT:
 * every exact figure goes through BigInt, and only already-scaled values become `number`.
 */
import type { TokenFiguresJson } from '../reads.js';
import { escapeHtml, formatUtc } from './layout.js';

export const DEFAULT_ORIGIN = 'https://pegproof.com';

/** Every registry token has 18 decimals today; test/pages.test.ts fails when one does not. /docs, the MCP
 * guide and the route descriptions state it from here. */
export const DOCUMENTED_DECIMALS = 18;
const MINUS = '−';

/** A token's name for reading: the on-chain name without the " • Robinhood Token" suffix every
 * registry name carries. The full on-chain name stays where names are compared (look-alikes). */
export function displayName(name: string): string {
  return name.replace(/\s*•\s*Robinhood Token$/, '');
}

/** Thousands separators on a plain digit string (the output of a BigInt's toString()). */
export function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Shares = token supply × ui multiplier / 1e18 (raw units). Without an observed multiplier the
 * token supply itself is returned, and callers say so next to the figure. */
export function sharesRaw(totalSupply: string, uiMultiplier: string | null): bigint {
  const raw = BigInt(totalSupply);
  return uiMultiplier === null ? raw : (raw * BigInt(uiMultiplier)) / 10n ** 18n;
}

/** The shared split of a scaled integer: sign, whole digits (ungrouped) and the fraction digits
 * with trailing zeros removed. formatAmount, plainUnits and formatUnits build on it. */
export function splitUnits(raw: bigint, decimals: number): { negative: boolean; whole: string; frac: string } {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  return {
    negative,
    whole: (abs / base).toString(),
    frac: (abs % base).toString().padStart(decimals, '0').replace(/0+$/, ''),
  };
}

/** Grouped, at most `maxFractionDigits` decimals, rounded toward zero, typographic minus. */
export function formatAmount(raw: bigint | string, decimals: number, maxFractionDigits = 2): string {
  const { negative, whole, frac } = splitUnits(typeof raw === 'bigint' ? raw : BigInt(raw), decimals);
  const f = frac.slice(0, maxFractionDigits).replace(/0+$/, '');
  return `${negative ? MINUS : ''}${groupThousands(whole)}${f ? '.' + f : ''}`;
}

/** Exact, grouped, ASCII minus: every fraction digit of a raw amount. */
export function formatUnits(raw: string, decimals: number): string {
  const negative = raw.startsWith('-');
  const { whole, frac } = splitUnits(BigInt(negative ? raw.slice(1) : raw), decimals);
  return `${negative ? '-' : ''}${groupThousands(whole)}${frac ? '.' + frac : ''}`;
}

/** A block number or block count, grouped. */
export function formatBlockCount(n: number): string {
  return Math.abs(n).toLocaleString('en-US');
}

/** A hex address or hash shortened to 0x1234…abcd. */
export function truncateAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** Exact, ungrouped, ASCII minus: for CSV. */
export function plainUnits(raw: bigint, decimals: number): string {
  const { negative, whole, frac } = splitUnits(raw, decimals);
  return `${negative ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
}

/** The B / M / k ladder both compact formatters share. The rung is chosen after rounding, so a
 * value that rounds up to 1000 of one rung prints as 1 of the next. `small` formats an absolute
 * value under 1,000. */
function compactAbs(abs: number, small: (abs: number) => string): string {
  const rungs: [number, string, number][] = [[1e9, 'B', 2], [1e6, 'M', 2], [1e3, 'k', 1]];
  const found = rungs.findIndex(([size]) => abs >= size);
  const start = found < 0 ? rungs.length : found; // rungs.length is the "under 1,000" form
  const render = (k: number): string => {
    if (k === rungs.length) return small(abs);
    const [size, suffix, digits] = rungs[k];
    return `${(abs / size).toFixed(digits)}${suffix}`;
  };
  const out = render(start);
  return start > 0 && parseFloat(out) >= 1000 ? render(start - 1) : out;
}

export function formatUsd(v: number): string {
  if (!Number.isFinite(v)) return '—';
  return `${v < 0 ? MINUS : ''}$${compactAbs(Math.abs(v), (a) => a.toFixed(2))}`;
}

export function formatCompact(v: number): string {
  if (!Number.isFinite(v)) return '—';
  return `${v < 0 ? MINUS : ''}${compactAbs(Math.abs(v), (a) => a.toFixed(a < 10 ? 2 : 0))}`;
}

export function formatPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const r = Math.round(v * 10) / 10;
  if (r === 0) return '0.0%';
  return `${r > 0 ? '+' : MINUS}${Math.abs(r).toFixed(1)}%`;
}

export function formatAge(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (s < 90) return 'just now';
  if (s < 5_400) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3_600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
}

export function dayToMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/** A 7-day change: "—" when supply is zero, "not enough history" when unknown. A rise is shown in
 * the --ok colour and a fall in --down; a change that rounds to 0.0% is left uncoloured. */
export function changeCell(pct: number | null, zeroSupply: boolean): string {
  if (zeroSupply) return '<span class="muted">—</span>';
  if (pct === null) return '<span class="muted">not enough history</span>';
  const text = escapeHtml(formatPct(pct));
  if (text.startsWith('+')) return `<span class="up">${text}</span>`;
  if (text.startsWith(MINUS)) return `<span class="down">${text}</span>`;
  return text;
}

/** The USD estimate for a tile: the figure, and a note naming its source and the time of the feed
 * round it came from (so a weekend price is visibly a Friday price). The price rules apply: no
 * supply, paused, absent — each stated, never a number in its place. */
export function usdParts(f: TokenFiguresJson | undefined): { figure: string; note: string } {
  const none = '<span class="muted">—</span>';
  if (!f) return { figure: none, note: '' };
  if (f.supply === 0) return { figure: '<span class="muted">no supply outstanding</span>', note: '' }; // never "≈ $0.00"
  if (f.price_paused) return { figure: none, note: 'price paused (corporate action)' };
  if (f.price_usd === null) return { figure: none, note: 'no on-chain price' };
  const asOf = f.price_updated_at === null ? '' : `as of ${escapeHtml(formatUtc(f.price_updated_at * 1000))}`;
  if (f.usd === null) return { figure: none, note: asOf ? `price ${asOf}` : '' };
  // The tile's label already says "Value estimate", so the note names only the source.
  return { figure: `≈ ${escapeHtml(formatUsd(f.usd))}`, note: `Chainlink${asOf ? `, ${asOf}` : ''}` };
}

export function renderReadAt(block: number | null, time: string | null): string {
  return block === null
    ? '<p class="muted read-at">Not measured yet.</p>'
    : `<p class="muted read-at">Figures read at block ${groupThousands(String(block))}${time ? ` (${escapeHtml(formatUtc(time))})` : ''}.</p>`;
}

/** The homepage's one-line freshness statement, in mono: the block its figures were read at, and
 * how long ago. */
export function renderReadAtLine(block: number, time: string, now: Date): string {
  return `<p class="read-at mono muted">Read at block ${groupThousands(String(block))}, ${escapeHtml(formatAge(time, now))}</p>`;
}

/** "Cite this page": the citation as copyable text (layout.ts's delegated copy button), an
 * optional lead sentence (trusted HTML from the caller) and an optional CSV link. */
export function renderCite(text: string, csvHref: string | null, lead?: string): string {
  const t = escapeHtml(text);
  return `<section class="cite"><h2>Cite this page</h2>${lead ? `<p>${lead}</p>` : ''}
<p><code>${t}</code> <button class="copy-btn" type="button" data-copy="${t}" aria-label="copy citation">⧉</button></p>
${csvHref ? `<p><a href="${escapeHtml(csvHref)}">Download CSV</a></p>` : ''}</section>`;
}
