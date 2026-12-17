export interface Env {
  /** The collector's database (Robinhood Chain). */
  DB: D1Database;
  /** The B20 monitor's database (Coinbase on Base). */
  B20_DB: D1Database;
  /** The Solana reader's database (xStocks and Ondo mints). */
  SOL_DB: D1Database;
  /** "1" serves the site; anything else, unset included, answers 503 on every route. */
  PUBLIC_ENABLED: string;
}
