/** One key per listed stock across issuers' tickers: BRK.B, BRK-B and brk b are the same stock;
 * GOOG and GOOGL stay two. */
export function stockKey(ticker: string): string {
  return ticker.toUpperCase().replace(/[.\-/\s]/g, '');
}
