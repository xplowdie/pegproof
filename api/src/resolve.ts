/**
 * Resolves a ticker or address against the in-memory registry (0 D1). Impostors resolve by exact
 * address only, never by ticker: ticker lookup consults REGISTRY alone, so a ticker an impostor
 * copies (NVDA) still resolves to the real token.
 */
import {
  REGISTRY,
  IMPOSTORS,
  OTHER_ISSUER_TOKENS,
  OTHER_ISSUER_LOOK_ALIKES,
  type RegistryEntry,
  type ImpostorEntry,
  type OtherIssuerToken,
  type OtherIssuerLookAlike,
} from './registry.gen.js';

export type Resolution =
  | { kind: 'token'; entry: RegistryEntry }
  | { kind: 'candidates'; candidates: RegistryEntry[] } // ambiguous ticker -> 200 with data.candidates[]
  | { kind: 'impostor'; entry: ImpostorEntry } // address-only, never ticker
  | { kind: 'unknown'; suggestions: string[] };

function groupByTicker(entries: readonly RegistryEntry[]): Map<string, RegistryEntry[]> {
  const map = new Map<string, RegistryEntry[]>();
  for (const entry of entries) {
    const ticker = entry.ticker.toUpperCase();
    const group = map.get(ticker);
    if (group) group.push(entry);
    else map.set(ticker, [entry]);
  }
  return map;
}

function mapByAddress(entries: readonly RegistryEntry[]): Map<string, RegistryEntry> {
  const map = new Map<string, RegistryEntry>();
  for (const entry of entries) map.set(entry.address.toLowerCase(), entry);
  return map;
}

const registryByTicker = groupByTicker(REGISTRY);
const registryByAddress = mapByAddress(REGISTRY);
const allTickers: readonly string[] = REGISTRY.map((e) => e.ticker.toUpperCase());

const impostorByAddress = new Map<string, ImpostorEntry>();
for (const entry of IMPOSTORS) impostorByAddress.set(entry.address.toLowerCase(), entry);

/** The real registry entry at `address` (any case), if any. */
export function entryForAddress(address: string): RegistryEntry | undefined {
  return registryByAddress.get(address.toLowerCase());
}

const otherIssuerTokenByAddress = new Map(OTHER_ISSUER_TOKENS.map((t) => [t.address, t]));
const otherIssuerLookAlikeByAddress = new Map(OTHER_ISSUER_LOOK_ALIKES.map((l) => [l.address, l]));

/** Another issuer's token at `address` (any case), as that issuer's own list gives it. Never a
 * registry token: resolveToken does not consult these, so the paid routes stay registry-only. */
function otherIssuerTokenFor(address: string): OtherIssuerToken | undefined {
  return otherIssuerTokenByAddress.get(address.toLowerCase());
}

/** A copy of another issuer's token at `address` (any case). */
function otherIssuerLookAlikeFor(address: string): OtherIssuerLookAlike | undefined {
  return otherIssuerLookAlikeByAddress.get(address.toLowerCase());
}

export type OtherIssuerResolution =
  | { kind: 'listed'; token: OtherIssuerToken }
  | { kind: 'look-alike'; copy: OtherIssuerLookAlike; copied: OtherIssuerToken };

/** What another issuer's list says about `address`: a listed token, else a copy of one (only when
 * the copied token is itself listed), else undefined. */
export function resolveOtherIssuer(address: string): OtherIssuerResolution | undefined {
  const token = otherIssuerTokenFor(address);
  if (token) return { kind: 'listed', token };
  const copy = otherIssuerLookAlikeFor(address);
  const copied = copy ? otherIssuerTokenFor(copy.imitates) : undefined;
  return copy && copied ? { kind: 'look-alike', copy, copied } : undefined;
}

/** Known copies of the token at `address` (impostors whose `mimics` is that address). */
export function impostorsOf(address: string): ImpostorEntry[] {
  return IMPOSTORS.filter((i) => i.mimics?.toLowerCase() === address.toLowerCase());
}

const ADDRESS_RE = /^0x[0-9a-f]+$/i;

function isAddress(s: string): boolean {
  return ADDRESS_RE.test(s);
}

function levenshtein(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i++) dp[i][0] = i;
  for (let j = 0; j < cols; j++) dp[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[rows - 1][cols - 1];
}

/** Other tickers within edit distance 2 or sharing the first two letters, at most 5. */
function suggestTickers(ticker: string, tickers: readonly string[]): string[] {
  const prefix = ticker.slice(0, 2);
  return tickers
    .filter((t) => t !== ticker)
    .map((t) => ({ t, d: levenshtein(ticker, t) }))
    .filter(({ t, d }) => d <= 2 || t.slice(0, 2) === prefix)
    .sort((a, b) => a.d - b.d || a.t.localeCompare(b.t))
    .slice(0, 5)
    .map(({ t }) => t);
}

/** `entries` is a test fixture for the ambiguous-ticker branch; impostors always come from the real set. */
export function resolveToken(input: string, entries: readonly RegistryEntry[] = REGISTRY): Resolution {
  const trimmed = input.trim();
  const usesRealRegistry = entries === REGISTRY;

  if (isAddress(trimmed)) {
    const address = trimmed.toLowerCase();
    const byAddress = usesRealRegistry ? registryByAddress : mapByAddress(entries);
    const token = byAddress.get(address);
    if (token) return { kind: 'token', entry: token };
    const impostor = impostorByAddress.get(address);
    if (impostor) return { kind: 'impostor', entry: impostor };
    return { kind: 'unknown', suggestions: [] };
  }

  const ticker = trimmed.toUpperCase();
  const byTicker = usesRealRegistry ? registryByTicker : groupByTicker(entries);
  const matches = byTicker.get(ticker);
  if (matches !== undefined) {
    if (matches.length === 1) return { kind: 'token', entry: matches[0] };
    return { kind: 'candidates', candidates: matches };
  }

  const tickers = usesRealRegistry ? allTickers : entries.map((e) => e.ticker.toUpperCase());
  return { kind: 'unknown', suggestions: suggestTickers(ticker, tickers) };
}
