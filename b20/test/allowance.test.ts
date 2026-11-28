import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi } from 'viem';
import { applySchema } from './helpers/schema.js';
import { ACTIVE_PAIRS_SQL, activePairs, allowanceTick } from '../src/allowance.js';
import { ALLOWANCE_ABI } from '../src/rpc.js';

// How much each active minter can mint now: the supply manager's own estimatedAllowance, read at the
// finalized block and kept as the latest value per (token, caller).
const db = (env as { DB: D1Database }).DB;
const MANAGER = '0xd1ca4dacdf3231011d175351f1f02d15c7c5664c';
const T1 = '0xb200000000000000000000c2e324d24d7eecd1fb';
const T2 = '0xb2000000000000000000002d0ba3164cc74f58b7';
const OFF = '0xb2000000000000000000009b870441031d4d8a41';
const C1 = '0x06fb2c28169d9f82d32339bc652b66558fababa8';
const C2 = '0x80ddf07b2f63c7ec19a1b6a27a8e1ede1f32d1f8';
const NOW = '2026-11-28T12:00:00.000Z';
const FIN = { number: 63_400_000, timestamp: 1_795_870_000 };
const MC_ABI = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);

let n = 0;
const log = (event: 'CallerConfigured' | 'CallerRemoved', token: string, caller: string, block: number) =>
  db
    .prepare('INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
    .bind(block, 1_790_000_000 + block, '0x' + (++n).toString(16).padStart(64, '0'), MANAGER, event, JSON.stringify(event === 'CallerConfigured' ? { token, caller, amount: '1000', interval: '86400' } : { token, caller }), token);
const token = (address: string) =>
  db
    .prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, ?, 'x', 8, '[]', 1, 1, ?, ?)")
    .bind(address, 'S' + address.slice(-4), NOW, NOW);

/** A Base RPC whose estimatedAllowance / maxAllowances answer from `values` (`token|caller` -> [available, max]); a missing pair fails. */
function rpc(values: Map<string, [bigint, bigint]>, calls: { n: number } = { n: 0 }): typeof fetch {
  return (async (_u: RequestInfo | URL, init?: RequestInit) => {
    calls.n++;
    const req = JSON.parse(String(init?.body));
    const { args } = decodeFunctionData({ abi: MC_ABI, data: req.params[0].data });
    const results = (args[0] as readonly { callData: `0x${string}` }[]).map((c) => {
      const d = decodeFunctionData({ abi: ALLOWANCE_ABI, data: c.callData });
      const [t, k] = d.args as readonly [string, string];
      const v = values.get(`${t.toLowerCase()}|${k.toLowerCase()}`);
      if (!v) return { success: false, returnData: '0x' };
      return { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [d.functionName === 'estimatedAllowance' ? v[0] : v[1]]) };
    });
    return Response.json({ jsonrpc: '2.0', id: req.id, result: encodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', result: results as any }) });
  }) as typeof fetch;
}
const stored = async () =>
  ((await db.prepare('SELECT token, caller, block, available, max_allowance FROM b20_allowance_state ORDER BY token, caller').all()).results ?? []) as any[];

describe('activePairs', () => {
  beforeEach(async () => {
    await applySchema(db);
    await db.batch([token(T1), token(T2), token(OFF), db.prepare('INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, ?, 1, ?)').bind(OFF, C1, NOW)]);
  });

  it('configured and not removed since, in log order; a re-configured caller is active again; off-list tokens left out', async () => {
    await db.batch([
      log('CallerConfigured', T1, C1, 10),
      log('CallerConfigured', T1, C2, 11),
      log('CallerRemoved', T1, C2, 12),
      log('CallerConfigured', T2, C2, 13),
      log('CallerRemoved', T2, C2, 14),
      log('CallerConfigured', T2, C2, 15),
      log('CallerConfigured', OFF, C1, 16),
    ]);
    expect(await activePairs(db)).toEqual([
      { token: T1, caller: C1 },
      { token: T2, caller: C2 },
    ]);
  });

  it('reads through the partial index on the two caller events, not the whole log table', async () => {
    const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${ACTIVE_PAIRS_SQL}`).all<{ detail: string }>()).results ?? [];
    expect(plan.map((r) => r.detail).join(' ')).toContain('idx_b20_logs_caller_events');
  });
});

describe('allowanceTick', () => {
  beforeEach(async () => {
    await applySchema(db);
    await db.batch([token(T1), token(T2), log('CallerConfigured', T1, C1, 10), log('CallerConfigured', T2, C1, 11)]);
  });

  it('stores the latest read per active pair and says whether anything changed', async () => {
    const values = new Map<string, [bigint, bigint]>([[`${T1}|${C1}`, [900n, 1000n]], [`${T2}|${C1}`, [50n, 50n]]]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(true);
    expect(await stored()).toEqual([
      { token: T2, caller: C1, block: FIN.number, available: '50', max_allowance: '50' },
      { token: T1, caller: C1, block: FIN.number, available: '900', max_allowance: '1000' },
    ].sort((a, b) => a.token.localeCompare(b.token)));
    // Same values one block later: nothing changed, but the stored block is the latest read.
    expect(await allowanceTick(db, 'https://rpc', { ...FIN, number: FIN.number + 1 }, rpc(values))).toBe(false);
    expect((await stored()).every((r) => r.block === FIN.number + 1)).toBe(true);
    // A refill step (more available, still below the maximum) is stored but is no change worth a rebuild:
    // while a minter refills, every block would otherwise rebuild the summary (two scans of b20_logs).
    values.set(`${T1}|${C1}`, [950n, 1000n]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(false);
    expect((await stored()).find((r) => r.token === T1).available).toBe('950');
    // A mint (less available) is.
    values.set(`${T1}|${C1}`, [500n, 1000n]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(true);
    // The refill is published at each tenth of the maximum, so "available now" is never more than a tenth
    // behind the stored read: 500 -> 550 stays in the same tenth, 550 -> 650 crosses one.
    values.set(`${T1}|${C1}`, [550n, 1000n]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(false);
    values.set(`${T1}|${C1}`, [650n, 1000n]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(true);
    // Reaching the maximum is: the token now counts as full on /coinbase.
    values.set(`${T1}|${C1}`, [1000n, 1000n]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(true);
    // A new maximum (the admin reconfigured) is.
    values.set(`${T1}|${C1}`, [2000n, 2000n]);
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(values))).toBe(true);
  });

  it('a pair removed since is deleted; a failed read keeps the previous row', async () => {
    const values = new Map<string, [bigint, bigint]>([[`${T1}|${C1}`, [900n, 1000n]], [`${T2}|${C1}`, [50n, 50n]]]);
    await allowanceTick(db, 'https://rpc', FIN, rpc(values));
    await db.batch([log('CallerRemoved', T2, C1, 20)]);
    values.delete(`${T1}|${C1}`); // T1's read now fails
    expect(await allowanceTick(db, 'https://rpc', { ...FIN, number: FIN.number + 5 }, rpc(values))).toBe(true);
    expect(await stored()).toEqual([{ token: T1, caller: C1, block: FIN.number, available: '900', max_allowance: '1000' }]);
  });

  it('no active pair: no RPC call', async () => {
    await db.batch([log('CallerRemoved', T1, C1, 30), log('CallerRemoved', T2, C1, 31)]);
    const calls = { n: 0 };
    expect(await allowanceTick(db, 'https://rpc', FIN, rpc(new Map(), calls))).toBe(false);
    expect(calls.n).toBe(0);
  });
});
