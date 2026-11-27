import type { Sleep } from '../../b20/src/sleep.js';

export interface Env {
  DB: D1Database;
  HYPERSYNC_URL: string;
  /** Secret: set with `wrangler secret put HYPERSYNC_TOKEN`. */
  HYPERSYNC_TOKEN: string;
}

/** Outside effects a tick needs, injectable for tests. */
export interface Deps {
  fetchFn: typeof fetch;
  sleepFn?: Sleep;
}
