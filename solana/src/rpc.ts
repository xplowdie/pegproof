/**
 * Solana JSON-RPC over plain fetch, one client per provider. The free plans limit requests per second
 * (Helius 10, Chainstack 5 on mainnet), so every call waits `paceMs` first. A 429, a 403 or a
 * challenge page gets one retry after a second, then RpcRefused: the caller drops that tick's work
 * instead of acting on half an answer. The URL carries the provider's key, so it never reaches an
 * error message.
 */
import { parseMint } from './core/mint.js';
import type { MintPowers, RawAccount, RawTx, SigInfo } from './core/types.js';
import type { Sleep } from './sleep.js';

export class RpcRefused extends Error {
  constructor(detail: string) {
    super(`Solana RPC refused: ${detail}`);
    this.name = 'RpcRefused';
  }
}

/** A JSON-RPC error answer: the provider read the request and refused this call (e.g. an unsupported
 * transaction version), as opposed to a refused or failed connection. */
export class RpcError extends Error {
  constructor(readonly code: number | null, message: string) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface RpcClient {
  url: string;
  fetchFn: typeof fetch;
  sleep: Sleep;
  paceMs: number;
}

const RETRY_DELAY_MS = 1_000;
const CHALLENGE = /challenge-platform|cf-chl|Just a moment/i;
/** getMultipleAccounts takes at most 100 keys. */
const MAX_KEYS_PER_CALL = 100;

let rpcId = 0;

/** Replaces each given URL and any `api-key=…` with "[rpc]". */
export function redact(text: string, urls: readonly string[]): string {
  let out = text;
  for (const u of urls) if (u) out = out.split(u).join('[rpc]');
  return out.replace(/api-key=[^\s&"']+/g, '[rpc]');
}

export async function rpcCall<T>(c: RpcClient, method: string, params: unknown[]): Promise<T> {
  let detail = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    await c.sleep(attempt === 0 ? c.paceMs : RETRY_DELAY_MS);
    const res = await c.fetchFn(c.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
    const text = await res.text();
    let body: { result?: T; error?: { code?: number; message?: string } } | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    // Rate limits, and a challenge page only when the body is not JSON: a JSON answer may quote any text
    // (a memo, a log line) chosen by whoever sent the transaction.
    if (res.status === 429 || res.status === 403 || (body === null && CHALLENGE.test(text))) {
      detail = `${method}: HTTP ${res.status}${body === null && CHALLENGE.test(text) ? ' (challenge page)' : ''}`;
      continue;
    }
    if (!res.ok || body === null) throw new Error(`${method}: HTTP ${res.status}${body === null ? ' (not JSON)' : ''}`);
    if (body.error) throw new RpcError(body.error.code ?? null, redact(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`, [c.url]));
    return body.result as T;
  }
  throw new RpcRefused(detail);
}

/** Every mint's account, in input order (null when the account does not exist), and the lowest slot
 * among the chunks' answers: the read is no newer than that slot. */
export async function getMints(c: RpcClient, mints: readonly string[]): Promise<{ slot: number; accounts: (RawAccount | null)[] }> {
  const accounts: (RawAccount | null)[] = [];
  let slot = Infinity;
  for (let i = 0; i < mints.length; i += MAX_KEYS_PER_CALL) {
    const chunk = mints.slice(i, i + MAX_KEYS_PER_CALL);
    const out = await rpcCall<{ context: { slot: number }; value: (RawAccount | null)[] }>(c, 'getMultipleAccounts', [chunk, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    if (out.value.length !== chunk.length) throw new Error(`getMultipleAccounts: ${out.value.length} accounts for ${chunk.length} keys`);
    accounts.push(...out.value);
    slot = Math.min(slot, out.context.slot);
  }
  return { slot: slot === Infinity ? 0 : slot, accounts };
}

/** The key's finalized signatures newer than `until` (all of its newest 1,000 when null) and older than
 * `before` when given, newest first. Only transactions that pass the key as an account are listed. */
export async function getNewSignatures(c: RpcClient, key: string, until: string | null, before?: string): Promise<SigInfo[]> {
  const opts: Record<string, unknown> = { limit: 1000, commitment: 'finalized' };
  if (until) opts.until = until;
  if (before) opts.before = before;
  return rpcCall<SigInfo[]>(c, 'getSignaturesForAddress', [key, opts]);
}

export async function getTx(c: RpcClient, signature: string): Promise<RawTx | null> {
  return rpcCall<RawTx | null>(c, 'getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized' }]);
}

/** Every mint's powers, in input order, and the slot the read is no newer than. */
export async function readMints(c: RpcClient, mints: readonly string[]): Promise<{ slot: number; states: MintPowers[] }> {
  const { slot, accounts } = await getMints(c, mints);
  return { slot, states: accounts.map((a, i) => parseMint(mints[i], a)) };
}
