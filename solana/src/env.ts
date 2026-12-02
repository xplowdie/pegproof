import { realSleep, type Sleep } from './sleep.js';

export interface Env {
  DB: D1Database;
  /** Secret: the primary RPC URL (Helius; its key is in it), `wrangler secret put SOLANA_RPC`. */
  SOLANA_RPC: string;
  /** Secret: the second provider's URL (Chainstack), read once an hour, `wrangler secret put SOLANA_RPC_2`. */
  SOLANA_RPC_2: string;
}

/** Outside effects a tick needs, injectable for tests. */
export interface Deps {
  fetchFn: typeof fetch;
  sleepFn?: Sleep;
}

export const sleepOf = (deps: Deps): Sleep => deps.sleepFn ?? realSleep;
