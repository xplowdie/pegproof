import { realSleep, type Sleep } from './sleep.js';

export interface Env {
  DB: D1Database;
  /** Secret: the Base RPC URL (a keyed provider's key is in it), set with `wrangler secret put BASE_RPC`. */
  BASE_RPC: string;
  HYPERSYNC_URL: string;
  /** Secret: set with `wrangler secret put HYPERSYNC_TOKEN`. */
  HYPERSYNC_TOKEN: string;
}

/** Outside effects a tick needs, injectable for tests. */
export interface Deps {
  fetchFn: typeof fetch;
  sleepFn?: Sleep;
}

export const sleepOf = (deps: Deps): Sleep => deps.sleepFn ?? realSleep;
