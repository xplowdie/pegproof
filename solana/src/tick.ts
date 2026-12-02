/**
 * The Worker's minute. Every minute the watched keys' new transactions; on minutes divisible by 10
 * every listed mint, all 21 chunks before any write, so a refused chunk leaves the previous read
 * standing; at minute 5 of each hour the read through the second provider. The summaries are rebuilt
 * once per minute, after whichever of these ran.
 */
import { diffPowers } from './core/diff.js';
import { classifyTx } from './core/classify.js';
import { compareReads, confirmDisagreements, movedMints, type Disagreement } from './core/crosscheck.js';
import { buildIssuerSummary, type StoredChange } from './core/summary.js';
import { AUTHORITY_TYPE_POWER, type Issuer, type KeyUse, type MintPowers, type SigInfo } from './core/types.js';
import { getNewSignatures, getTx, readMints, redact, RpcError, RpcRefused, type RpcClient } from './rpc.js';
import { addKey, getMetas, keysToWatch, listedOf, loadStates, recentForSummary, saveRead, saveSummary, saveUses, setMeta, syncKeys, watchFromStart, type WatchedKey } from './store.js';
import { LIST_DATE, SOLANA_MINTS } from './lists.gen.js';
import { sleepOf, type Deps, type Env } from './env.js';

const HELIUS_PACE_MS = 120;
const CHAINSTACK_PACE_MS = 250;
const ISSUERS: readonly Issuer[] = ['xstocks', 'ondo'];
const MINTS: readonly string[] = SOLANA_MINTS.map((m) => m.mint);
const LISTED_SET: ReadonlySet<string> = new Set(MINTS);

const primaryClient = (env: Env, deps: Deps): RpcClient => ({ url: env.SOLANA_RPC, fetchFn: deps.fetchFn, sleep: sleepOf(deps), paceMs: HELIUS_PACE_MS });
const secondClient = (env: Env, deps: Deps): RpcClient => ({ url: env.SOLANA_RPC_2, fetchFn: deps.fetchFn, sleep: sleepOf(deps), paceMs: CHAINSTACK_PACE_MS });

/** Transactions classified per minute across all keys, shared equally so a busy (or spammed) key cannot
 * starve the others; the rest wait for the next minute. */
export const MAX_TX_PER_MINUTE = 40;
/** Minutes a listed signature may stay unserved before it is recorded as unreadable and passed. */
const MAX_STUCK_TRIES = 10;
/** Pages of 1,000 signatures read back to a key's cursor (after a long stop of the Worker). */
const MAX_SIGNATURE_PAGES = 5;

/** Runs `fn`; a provider's refusal is logged (without the keyed URL) and gives null. */
async function skipIfRefused<T>(env: Env, what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof RpcRefused)) throw e;
    console.log(redact(`solana: ${what} skipped: ${e.message}`, [env.SOLANA_RPC, env.SOLANA_RPC_2]));
    return null;
  }
}

export async function runMinute(env: Env, deps: Deps, now: Date): Promise<void> {
  const minute = now.getUTCMinutes();
  const nowIso = now.toISOString();
  // Each step runs even when an earlier one fails; the first failure is thrown at the end, so the run
  // still shows as failed.
  const errors: unknown[] = [];
  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      errors.push(e);
      console.error(redact(`solana: ${what} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`, [env.SOLANA_RPC, env.SOLANA_RPC_2]));
      return null;
    }
  };
  const watched = await step('key watch', () => watchKeysOnce(env, deps, nowIso));
  let rebuilt = false;
  if (minute % 10 === 0) rebuilt = (await step('state read', () => readAllMints(env, deps, nowIso))) === true;
  if (minute === 5) rebuilt = ((await step('cross-check', () => crossCheck(env, deps, nowIso))) ?? null) !== null || rebuilt;
  if (!rebuilt && watched?.touched.length) await step('summary', () => rebuildSummaries(env.DB, nowIso, watched.touched));
  if (errors.length) throw errors[0];
}

/** Every mint through the second provider, then again through the first; returns the differences
 * that were also there an hour ago, or null when a provider refused (the previous result stands). */
export async function crossCheck(env: Env, deps: Deps, nowIso: string): Promise<Disagreement[] | null> {
  const db = env.DB;
  const reads = await skipIfRefused(env, 'cross-check', async () => ({ second: await readMints(secondClient(env, deps), MINTS), primary: await readMints(primaryClient(env, deps), MINTS) }));
  if (!reads) return null;
  // Values that moved on the first provider since its last stored read may move between these two reads too.
  const stored = await loadStates(db);
  const current = compareReads(reads.primary.states, reads.second.states, movedMints(stored, reads.primary.states));
  const previous = JSON.parse((await getMetas(db, ['xcheck_last'])).get('xcheck_last') ?? '[]') as Disagreement[];
  const confirmed = confirmDisagreements(previous, current);
  await db.batch([setMeta(db, 'xcheck_last', JSON.stringify(current)), setMeta(db, 'xcheck_confirmed', JSON.stringify(confirmed)), setMeta(db, 'xcheck_at', nowIso)]);
  await rebuildSummaries(db, nowIso, ISSUERS, [...stored.values()]);
  return confirmed;
}

/** The key's signatures to classify, oldest first: after its cursor, or from `since_slot` for a key
 * found after the first run. None for a key seen in the very first run: it starts at its newest. */
async function pending(c: RpcClient, k: WatchedKey): Promise<{ todo: SigInfo[]; newest: string | null; gap: boolean }> {
  const firstRun = k.last_signature === null && k.since_slot === null;
  const all: SigInfo[] = [];
  let before: string | undefined;
  let gap = false;
  for (let page = 0; ; page++) {
    const got = await getNewSignatures(c, k.key, k.last_signature, before);
    all.push(...got);
    const reachedSince = k.since_slot !== null && got.length > 0 && got[got.length - 1].slot < k.since_slot;
    if (got.length < 1000 || reachedSince || firstRun) break;
    if (page + 1 >= MAX_SIGNATURE_PAGES) {
      gap = true;
      break;
    }
    before = got[got.length - 1].signature;
  }
  const newest = all[0]?.signature ?? null;
  if (firstRun) return { todo: [], newest, gap };
  const todo = (k.last_signature === null ? all.filter((s) => s.slot >= (k.since_slot as number)) : all).reverse();
  return { todo, newest, gap };
}

/** A use that records a transaction the provider would not serve, so the key's trail says so. */
const unreadable = (s: SigInfo, key: string, why: string): KeyUse => ({
  signature: s.signature, slot: s.slot, block_time: s.blockTime, key, kind: 'other', mint: null, listed: false, amount: null, from: null, from_owner: null,
  to: null, new_authority: null, detail: `unreadable: ${why}`, via: 'unknown', failed: s.err != null,
});

/** Classifies the watched keys' new transactions, each key at most its share of MAX_TX_PER_MINUTE, and
 * stores them; returns the uses stored and the issuers whose summary they change. A refusal stops the
 * minute, keeping what was stored. */
async function watchKeysOnce(env: Env, deps: Deps, nowIso: string): Promise<{ stored: number; touched: Issuer[] }> {
  const db = env.DB;
  const c = primaryClient(env, deps);
  let stored = 0;
  const touched = new Set<Issuer>();
  await skipIfRefused(env, 'key watch this minute', async () => {
    const keys = await keysToWatch(db);
    const share = Math.max(1, Math.ceil(MAX_TX_PER_MINUTE / Math.max(1, keys.length)));
    for (const k of keys) {
      const { todo, newest, gap } = await pending(c, k);
      if (gap) console.log(`solana: ${k.key} has more than ${MAX_SIGNATURE_PAGES * 1000} new signatures; the oldest of them are not read`);
      if (todo.length === 0) {
        // A first-run key starts at its newest signature, or, with none yet, at its first; a later key with
        // nothing since its slot moves past what it had.
        if (k.last_signature === null && newest) await saveUses(db, k.key, k.issuer, [], newest, nowIso);
        else if (k.last_signature === null && k.since_slot === null) await watchFromStart(db, k.key, nowIso);
        continue;
      }
      const uses: KeyUse[] = [];
      let last: string | null = null;
      let done = 0;
      let stuck = 0;
      for (const s of todo.slice(0, share)) {
        let tx: Awaited<ReturnType<typeof getTx>> = null;
        let why: string | null = null;
        try {
          tx = await getTx(c, s.signature);
        } catch (e) {
          if (e instanceof RpcRefused) throw e;
          // The provider answered and refuses this one transaction: record it and go on. Anything else
          // (HTTP 5xx, network) is treated like a transaction not served yet.
          if (e instanceof RpcError) why = e.message;
        }
        if (!tx && !why) {
          stuck = k.stuck_tries + 1;
          if (stuck < MAX_STUCK_TRIES) break;
          why = `not served for ${MAX_STUCK_TRIES} minutes`;
          stuck = 0;
        }
        uses.push(...(why ? [unreadable(s, k.key, why)] : classifyTx(tx!, s.signature, k.key, LISTED_SET)));
        last = s.signature;
        done++;
      }
      await saveUses(db, k.key, k.issuer, uses, last, nowIso, { backlog: todo.length - done, stuckTries: stuck });
      stored += uses.length;
      if (uses.length) touched.add(k.issuer);
      for (const u of uses) {
        const power = u.kind === 'set_authority' && u.detail ? AUTHORITY_TYPE_POWER[u.detail] : undefined;
        // The new key's own history does not hold this transaction (it is only named in the data).
        if (power && u.new_authority && u.listed && !u.failed) await addKey(db, u.new_authority, k.issuer, power, u.slot, nowIso);
      }
    }
  });
  return { stored, touched: [...touched] };
}

/** watchKeysOnce, then the summaries it changed; returns the uses stored. */
export async function watchKeys(env: Env, deps: Deps, nowIso: string): Promise<number> {
  const { stored, touched } = await watchKeysOnce(env, deps, nowIso);
  if (touched.length) await rebuildSummaries(env.DB, nowIso, touched);
  return stored;
}

/** Reads every listed mint, stores what moved, adds new keys and rebuilds both summaries; false when the
 * provider refused (nothing written). */
export async function readAllMints(env: Env, deps: Deps, nowIso: string): Promise<boolean> {
  const read = await skipIfRefused(env, 'state read this tick', () => readMints(primaryClient(env, deps), MINTS));
  if (!read) return false;
  const db = env.DB;
  const prev = await loadStates(db);
  // A mint that was there and now answers null, or comes back unparsed, is read once more before it is
  // believed: one degraded node must not put "not found on chain" on the page.
  const doubtful = read.states.filter((s) => (s.program === 'missing' && prev.has(s.mint) && prev.get(s.mint)!.program !== 'missing') || s.program === 'unparsed').map((s) => s.mint);
  if (doubtful.length) {
    const again = await skipIfRefused(env, 'state re-read this tick', () => readMints(primaryClient(env, deps), doubtful));
    if (!again) return false;
    const byMint = new Map(again.states.map((s) => [s.mint, s]));
    // Still unparsed: keep the stored state, so the read says nothing new about that mint.
    read.states = read.states.map((s) => {
      const r = byMint.get(s.mint) ?? s;
      return r.program === 'unparsed' ? (prev.get(s.mint) ?? r) : r;
    });
  }
  const changes: StoredChange[] = read.states.flatMap((s) => diffPowers(prev.get(s.mint) ?? null, s).map((c) => ({ ...c, symbol: listedOf(s.mint)?.symbol ?? '', slot: read.slot, seen_at: nowIso })));
  const meta = await getMetas(db, ['last_read_slot', 'bootstrapped']);
  const bootstrapped = meta.get('bootstrapped') === '1';
  await saveRead(db, read.states, prev, changes, read.slot, nowIso);
  // A key that appears after the first run gained its power after the previous read at the latest.
  await syncKeys(db, read.states, nowIso, bootstrapped && meta.has('last_read_slot') ? Number(meta.get('last_read_slot')) : null);
  if (!bootstrapped) await setMeta(db, 'bootstrapped', '1').run();
  await rebuildSummaries(db, nowIso, ISSUERS, read.states, { readAt: nowIso, slot: read.slot });
  return true;
}

/** The issuers' summaries from these states (or the stored ones) and the stored uses and changes. */
export async function rebuildSummaries(db: D1Database, nowIso: string, issuers: readonly Issuer[], states?: readonly MintPowers[], lastRead?: { readAt: string; slot: number }): Promise<void> {
  const all = states ?? [...(await loadStates(db)).values()];
  let read = lastRead;
  if (!read) {
    const meta = await getMetas(db, ['last_read_at', 'last_read_slot']);
    read = { readAt: meta.get('last_read_at') ?? nowIso, slot: Number(meta.get('last_read_slot') ?? 0) };
  }
  for (const issuer of issuers) {
    const recent = await recentForSummary(db, issuer, nowIso);
    await saveSummary(db, buildIssuerSummary(issuer, SOLANA_MINTS, all, recent, { listDate: LIST_DATE, readAt: read.readAt, slot: read.slot }), nowIso);
  }
}
