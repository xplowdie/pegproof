/** Coinbase's public list of tokenized stocks (no key, paged). */
import { isAddress } from 'viem';
import { COINBASE_LIST_URL } from './config.js';

export interface ListedToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  isin: string | null;
  multiplier: string;
  /** Whole tokens as Coinbase states them ("106.0015844"), not raw units; '' when absent. */
  totalSupply: string;
  firstMintDate: string | null;
  pausedFeatures: string[];
}

const MAX_PAGES = 10;

/** Every page of the list; throws if any page fails, so a partial list is never used. */
export async function fetchCoinbaseList(fetchFn: typeof fetch): Promise<ListedToken[]> {
  const out: ListedToken[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(COINBASE_LIST_URL);
    url.searchParams.set('page_size', '500');
    if (pageToken) url.searchParams.set('page_token', pageToken);
    const res = await fetchFn(url.toString());
    if (!res.ok) throw new Error(`Coinbase list HTTP ${res.status} on page ${page + 1}`);
    const body = (await res.json()) as { tokens?: Record<string, unknown>[]; next_page_token?: string };
    for (const r of body.tokens ?? []) {
      // A row without a valid EVM address would sit in every log filter and make each one fail.
      if (!isAddress(String(r.contract_address ?? ''), { strict: false })) continue;
      out.push({
        address: String(r.contract_address).toLowerCase(),
        symbol: String(r.symbol),
        name: String(r.name ?? ''),
        decimals: Number(r.decimals ?? 8),
        isin: r.isin ? String(r.isin) : null,
        multiplier: String(r.multiplier ?? ''),
        totalSupply: String(r.total_supply ?? ''),
        firstMintDate: r.first_mint_date ? String(r.first_mint_date) : null,
        pausedFeatures: Array.isArray(r.paused_features) ? r.paused_features.map(String) : [],
      });
    }
    pageToken = body.next_page_token || undefined;
    if (!pageToken) return out;
  }
  throw new Error(`Coinbase list has more than ${MAX_PAGES} pages`);
}


/** Whether a listed token has been minted: only those are tracked. */
export const isMinted = (t: ListedToken) => Number(t.totalSupply || 0) > 0 || t.firstMintDate !== null;
