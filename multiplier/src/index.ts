/**
 * pegproof-multiplier: every 10 minutes, the multiplier events of the registry's tokens on Robinhood
 * Chain from HyperSync, into mult_events; the api applies the Multiplier rule at render. Only the
 * registry's addresses are asked for, so a contract anyone deploys cannot fill the table. When the
 * registry changes, the chain is read again from the start (two HyperSync calls for the whole chain on
 * 2026-11-09), so a newly listed token's earlier events are not missed. Logs within SAFETY_BLOCKS of
 * HyperSync's archive height wait for a later tick, so a reorganized tip is never stored.
 */
import { TOPIC } from '../../b20/src/core/abi.js';
import { decodeLog } from '../../b20/src/core/decode.js';
import { fetchLogs, HYPERSYNC_PACING_MS } from '../../b20/src/hypersync.js';
import { realSleep } from '../../b20/src/sleep.js';
import { REGISTRY } from '../../collector/src/registry.gen.js';
import type { Deps, Env } from './env.js';

export type { Deps, Env } from './env.js';

export const MULT_TOPICS = {
  UIMultiplierUpdated: TOPIC.UIMultiplierUpdated,
  UIMultiplierUpdateCancelled: TOPIC.UIMultiplierUpdateCancelled,
  MultiplierUpdated: TOPIC.MultiplierUpdated,
} as const;

/** About 5 minutes of Robinhood Chain blocks (~10 per second). */
export const SAFETY_BLOCKS = 3_000;
/** The block range asked for per call; HyperSync may answer less and says where to go on. */
const SPAN = 50_000_000;
/** HyperSync calls per tick at most; the first backfill of the whole chain needed 2. */
const MAX_PAGES = 10;

export interface TickResult {
  from: number;
  to: number;
  stored: number;
  undecoded: number;
  error?: string;
}

export interface Row {
  block: number;
  block_time: number;
  tx_hash: string;
  log_index: number;
  address: string;
  event: string;
  old: string | null;
  new: string;
  effective_at: number;
}

/** A decoded multiplier log as mult_events stores it, or null for any other log. */
export function toRow(log: Parameters<typeof decodeLog>[0]): Row | null {
  const d = decodeLog(log);
  if (!d) return null;
  const base = { block: d.block, block_time: d.blockTime, tx_hash: d.txHash, log_index: d.logIndex, address: d.address, event: d.event };
  const a = d.args as Record<string, string>;
  if (d.event === 'UIMultiplierUpdated') return { ...base, old: a.oldMultiplier!, new: a.newMultiplier!, effective_at: Number(a.effectiveAtTimestamp) };
  if (d.event === 'UIMultiplierUpdateCancelled') return { ...base, old: null, new: a.cancelledMultiplier!, effective_at: Number(a.cancelledEffectiveAt) };
  if (d.event === 'MultiplierUpdated') return { ...base, old: null, new: a.multiplier!, effective_at: d.blockTime };
  return null;
}

async function hashOf(addresses: readonly string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(addresses.join(',')));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function runTick(env: Env, deps: Deps, nowIso: string, tokens: readonly string[] = REGISTRY.map((e) => e.address)): Promise<TickResult> {
  const db = env.DB;
  const sleep = deps.sleepFn ?? realSleep;
  const addresses = [...new Set(tokens.map((a) => a.toLowerCase()))].sort();
  // HyperSync reads an empty address list as every address.
  if (addresses.length === 0) return { from: 0, to: -1, stored: 0, undecoded: 0, error: 'no token addresses to read' };
  const hash = await hashOf(addresses);
  const cur = await db.prepare('SELECT last_block, addresses_hash FROM mult_cursor WHERE id = 1').first<{ last_block: number; addresses_hash: string }>();
  const start = cur && cur.addresses_hash === hash ? cur.last_block : -1;
  const result: TickResult = { from: start + 1, to: start, stored: 0, undecoded: 0 };
  let last = start;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      if (page > 0) await sleep(HYPERSYNC_PACING_MS);
      const from = last + 1;
      const res = await fetchLogs({
        url: env.HYPERSYNC_URL,
        token: env.HYPERSYNC_TOKEN,
        fromBlock: from,
        toBlock: from + SPAN,
        filters: [{ address: addresses, topics: [[MULT_TOPICS.UIMultiplierUpdated, MULT_TOPICS.UIMultiplierUpdateCancelled, MULT_TOPICS.MultiplierUpdated]] }],
        fetchFn: deps.fetchFn,
        sleepFn: sleep,
      });
      const safe = res.archiveHeight - SAFETY_BLOCKS;
      if (safe < from) break;
      const covered = Math.min(res.nextBlock - 1, safe);
      const rows: Row[] = [];
      for (const log of res.logs) {
        if (log.block > covered) continue;
        const row = toRow(log);
        if (row) rows.push(row);
        else result.undecoded++;
      }
      await db.batch([
        ...rows.map((r) =>
          db
            .prepare(
              `INSERT OR IGNORE INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(r.block, r.block_time, r.tx_hash, r.log_index, r.address, r.event, r.old, r.new, r.effective_at)
        ),
        db
          .prepare(
            `INSERT INTO mult_cursor (id, last_block, updated_at, addresses_hash) VALUES (1, ?1, ?2, ?4)
             ON CONFLICT(id) DO UPDATE SET last_block = ?1, updated_at = ?2, addresses_hash = ?4
             WHERE mult_cursor.last_block = ?3 OR mult_cursor.addresses_hash != ?4`
          )
          .bind(covered, nowIso, last, hash),
      ]);
      result.stored += rows.length;
      last = covered;
      result.to = covered;
      if (covered >= safe) break;
    }
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  }
  if (result.error) console.warn(`multiplier tick: ${result.error}`);
  return result;
}

/**
 * workerd rejects fetch called as a method of another object ("Illegal invocation"): the wrapper calls
 * the global fetch the same way however it is invoked.
 */
export const workerDeps = (): Deps => ({ fetchFn: (input, init) => fetch(input, init) });

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runTick(env, workerDeps(), new Date(controller.scheduledTime).toISOString());
  },
};
