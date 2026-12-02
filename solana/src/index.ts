/**
 * pegproof-solana: who controls the listed xStocks and Ondo mints on Solana, and when the keys act
 * (src/tick.ts). No public route: the api reads this Worker's database.
 */
import { redact } from './rpc.js';
import { runMinute } from './tick.js';
import type { Deps, Env } from './env.js';

export const workerDeps = (): Deps => ({ fetchFn: (input, init) => fetch(input, init) });

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    try {
      await runMinute(env, workerDeps(), new Date(controller.scheduledTime));
    } catch (e) {
      console.error(redact(e instanceof Error ? (e.stack ?? e.message) : String(e), [env.SOLANA_RPC, env.SOLANA_RPC_2]));
      throw e;
    }
  },
};
