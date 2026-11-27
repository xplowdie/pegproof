import { runTick, type TickResult } from '../src/index.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';
import type { SleepFn } from '../src/snapshots.js';

/**
 * `runTickFast`: `runTick` with `sleepFn` defaulting to a no-op, so takeSnapshots' pinned-read
 * stagger (PINNED_READ_STAGGER_PAUSE_MS=1500) costs no wall-clock time. Real sleeps made full-suite
 * runs destabilize the pool-workers D1 session ("Network connection lost"), so every test that
 * drives a full tick should use this instead of runTick. Production never imports it; tick.test.ts's
 * "sleepFn passthrough" test calls the real runTick with its own spy.
 */
export const NO_SLEEP: SleepFn = async (_ms: number): Promise<void> => {};

export function runTickFast(db: D1Database, clients: Clients, env: Env, nowIso: string, sleepFn: SleepFn = NO_SLEEP): Promise<TickResult> {
  return runTick(db, clients, env, nowIso, sleepFn);
}
