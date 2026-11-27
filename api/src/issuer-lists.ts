/**
 * Ondo's and xStocks' published token lists, as compiled from dated copies (issuer-lists.gen.ts,
 * written by scripts/gen-issuer-lists.ts). Parsed on first use: the module costs nothing until a
 * lookup, search or stock page needs it. Another issuer's token is never `official`: it is on that
 * issuer's published list, as of the copy's date.
 */
import { BSTOCKS_FOUND, BSTOCKS_SYMBOLS, ISSUER_LISTS_JSON } from './issuer-lists.gen.js';

export interface ListedToken {
  issuer: 'ondo' | 'xstocks';
  symbol: string;
  name: string;
  /** Lowercase. */
  address: string;
  /** Chains read in v1 where the list gives this address: 1, 56, 4663. */
  chain_ids: number[];
  underlying: string | null;
  underlying_isin: string | null;
  /** The underlying's exchange as the issuer gives it (xStocks), else null. */
  exchange: string | null;
  coingecko_id: string | null;
}

export interface BStocksSymbol {
  symbol: string;
  underlying: string;
}

/** The compiled form: one array per field, the same length each. */
export type ListColumns = { [K in keyof ListedToken]: ListedToken[K][] };

let tokens: ListedToken[] | null = null;
let byAddress: Map<string, ListedToken> | null = null;

export function listedTokens(): readonly ListedToken[] {
  if (!tokens) {
    const cols = JSON.parse(ISSUER_LISTS_JSON) as ListColumns;
    tokens = cols.symbol.map((_, i) => ({
      issuer: cols.issuer[i]!,
      symbol: cols.symbol[i]!,
      name: cols.name[i]!,
      address: cols.address[i]!,
      chain_ids: cols.chain_ids[i]!,
      underlying: cols.underlying[i]!,
      underlying_isin: cols.underlying_isin[i]!,
      exchange: cols.exchange[i]!,
      coingecko_id: cols.coingecko_id[i]!,
    }));
  }
  return tokens;
}

export function listedByAddress(address: string): ListedToken | undefined {
  if (!byAddress) byAddress = new Map(listedTokens().map((t) => [t.address, t]));
  return byAddress.get(address.toLowerCase());
}

export function bstocksSymbols(): readonly BStocksSymbol[] {
  return BSTOCKS_SYMBOLS;
}

/** bStocks' tokens found on chain: not an issuer list (the stock index marks them so). */
export function bstocksFound(): readonly { address: string; symbol: string; name: string }[] {
  return BSTOCKS_FOUND;
}
