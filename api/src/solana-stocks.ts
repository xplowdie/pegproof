/**
 * The Solana mints of a stock, from Ondo's and xStocks' published lists (listedSolanaMints). A mint
 * joins its row's underlying stock by the stock index's own rules (stocks.ts): Ondo's rows, xStocks'
 * assets on a US exchange, and those with no exchange given when the stock has a page. Kept apart from
 * Stock.tokens, whose numeric chain_ids feed the comparison (/compare, counts, pills): Solana is shown
 * beside it, not inside it. Static, built once per isolate; the callers gate it on solanaEnabled.
 */
import { stockKey } from '../../registry/src/stock-key.js';
import { listedSolanaMints, type ListedSolanaMint } from './issuer-lists.js';
import { ISSUER_IDS } from './pill-types.js';
import type { Env } from './env.js';
import type { StockSolana } from './render/stock-solana.js';
import { readSolStock, solanaEnabled } from './sol-read.js';
import { stockIndex, US_EXCHANGES } from './stocks.js';

let built: { byStock: Map<string, ListedSolanaMint[]>; byMint: Map<string, string> } | null = null;

function join(): NonNullable<typeof built> {
  if (built) return built;
  const index = stockIndex();
  const byStock = new Map<string, ListedSolanaMint[]>();
  const byMint = new Map<string, string>();
  for (const m of listedSolanaMints()) {
    if (!m.underlying) continue;
    const key = stockKey(m.underlying);
    if (!index.has(key)) continue;
    if (m.issuer === 'xstocks' && m.exchange && !US_EXCHANGES.has(m.exchange)) continue;
    byStock.set(key, [...(byStock.get(key) ?? []), m]);
    byMint.set(m.mint, key);
  }
  for (const mints of byStock.values()) mints.sort((a, b) => ISSUER_IDS.indexOf(a.issuer) - ISSUER_IDS.indexOf(b.issuer));
  return (built = { byStock, byMint });
}

/** The stock's Solana mints, Ondo's before xStocks' (the cards' order); [] for none. */
export function solanaMintsOfStock(key: string): readonly ListedSolanaMint[] {
  return join().byStock.get(key) ?? [];
}

/** The stock key a listed mint joins, as written (base58 is case-sensitive). */
export function stockOfSolanaMint(mint: string): string | undefined {
  return join().byMint.get(mint);
}

/** What a stock page shows on Solana: null when Solana is off or the stock has no listed mint (no read);
 * else the mints and one batch on the Solana database (readSolStock; null view when it fails). */
export async function solanaForStock(env: Env, key: string, now: Date): Promise<StockSolana | null> {
  if (!solanaEnabled(env)) return null;
  const mints = solanaMintsOfStock(key);
  if (mints.length === 0) return null;
  return { mints, view: await readSolStock(env, mints.map((m) => m.mint), now) };
}
