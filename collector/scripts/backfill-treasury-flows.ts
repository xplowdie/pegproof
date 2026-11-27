#!/usr/bin/env -S npx tsx
// One-off backfill of the transfers out of and into ONE treasury address over a block range, for
// every registry token at once. Written for 2026-10: Robinhood moved its mints to a second
// emission address (0xc5844f…e616) from block 92178167, before the registry knew it. The live
// ingester only asks the RPC for transfers from and to the treasuries it knows, so that address's
// `issue` and `redeem` transfers between then and the deploy that added it were never ingested.
// Mints and burns were (they are queried by the zero address), so reconciliation is unaffected.
//
// Two topic-filtered eth_getLogs per window (Transfer from the treasury, Transfer to it), with no
// contract filter: one pass covers every token. A window starts at INITIAL_WINDOW blocks and is
// halved on any RPC error (result-count cap, timeout), down to MIN_WINDOW; a Cloudflare challenge
// aborts the run. Logs from contracts outside the registry, and mints and burns, are dropped.
// Each kept log is classified with backfill-token-history.ts's classify() (the same rules as
// ingest.ts, and the same PLATFORM_* sets, which now include the address) and written as that
// script's `INSERT OR IGNORE INTO events` statement, so a re-applied or overlapping file is a
// no-op. Like that script, this never touches D1 and writes no dirty markers: detectors do not
// re-run over old transfers.
//
// Usage: npx tsx scripts/backfill-treasury-flows.ts --treasury 0x… --from-block N --to-block M
//          [--rpc-url URL] [--out-dir DIR] [--pace-ms 300]
// Then apply each file with: npx wrangler d1 execute pegproof --remote --file <file>

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGISTRY } from '../src/registry.gen.js';
import {
  addressToTopic,
  buildInsertStatement,
  chunkStatements,
  classify,
  isChallengeResponse,
  CloudflareChallengeError,
  type RawLog,
} from './backfill-token-history.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const INITIAL_WINDOW = 500_000n;
const MIN_WINDOW = 1_000n;
const STATEMENTS_PER_FILE = 500;

export interface Window { from: bigint; to: bigint }

/** Keeps registry-token transfers that are neither mints nor burns, classified, one per log. */
export function keepAndClassify(logs: readonly RawLog[]): { log: RawLog; token: string; kind: string }[] {
  const byAddress = new Map(REGISTRY.map((r) => [r.address.toLowerCase(), r]));
  const out: { log: RawLog; token: string; kind: string }[] = [];
  const seen = new Set<string>();
  for (const log of logs) {
    const entry = byAddress.get(log.address.toLowerCase());
    if (!entry || log.topics.length !== 3) continue;
    const key = `${log.transactionHash}:${log.logIndex}`;
    if (seen.has(key)) continue; // a transfer from the treasury to itself comes back from both queries
    seen.add(key);
    const from = '0x' + log.topics[1]!.slice(-40).toLowerCase();
    const to = '0x' + log.topics[2]!.slice(-40).toLowerCase();
    const kind = classify(from, to, entry.treasuries, entry.redemptions);
    if (kind === 'mint' || kind === 'burn') continue; // already ingested through the zero-address queries
    out.push({ log, token: entry.address, kind });
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getLogs(rpcUrl: string, topics: (string | null)[], w: Window, paceMs: number): Promise<RawLog[]> {
  await sleep(paceMs);
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'pegproof-backfill/1 (treasury flows)' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs',
      params: [{ topics, fromBlock: '0x' + w.from.toString(16), toBlock: '0x' + w.to.toString(16) }] }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.text();
  if (isChallengeResponse(res.status, body)) throw new CloudflareChallengeError(`Cloudflare challenge at ${w.from}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  const json = JSON.parse(body) as { result?: RawLog[]; error?: { message: string } };
  if (json.error) throw new Error(json.error.message);
  return json.result ?? [];
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const treasury = flag('--treasury')?.toLowerCase();
  const fromArg = flag('--from-block');
  const toArg = flag('--to-block');
  if (!treasury || !/^0x[0-9a-f]{40}$/.test(treasury) || !fromArg || !toArg) {
    console.error('usage: npx tsx scripts/backfill-treasury-flows.ts --treasury 0x… --from-block N --to-block M [--rpc-url URL] [--out-dir DIR] [--pace-ms 300]');
    process.exit(2);
  }
  const rpcUrl = flag('--rpc-url') ?? 'https://rpc.mainnet.chain.robinhood.com';
  const outDir = path.resolve(flag('--out-dir') ?? `backfill-treasury-${treasury.slice(2, 8)}`);
  const paceMs = Number(flag('--pace-ms') ?? 300);
  const end = BigInt(toArg);
  const topicT = addressToTopic(treasury);

  const logs: RawLog[] = [];
  let calls = 0;
  let from = BigInt(fromArg);
  let width = INITIAL_WINDOW;
  while (from <= end) {
    const w = { from, to: from + width - 1n > end ? end : from + width - 1n };
    try {
      const out = await getLogs(rpcUrl, [TRANSFER_TOPIC, topicT, null], w, paceMs);
      const inn = await getLogs(rpcUrl, [TRANSFER_TOPIC, null, topicT], w, paceMs);
      calls += 2;
      logs.push(...out, ...inn);
      console.error(`[treasury-flows] ${w.from}-${w.to}: ${out.length} out, ${inn.length} in`);
      from = w.to + 1n;
      if (out.length + inn.length < 2_000) width *= 2n;
    } catch (e) {
      calls += 1;
      if (e instanceof CloudflareChallengeError) {
        console.error(`[treasury-flows] ${e.message}; stopping. Resume with --from-block ${from}`);
        process.exit(1);
      }
      if (width <= MIN_WINDOW) throw e;
      width /= 2n;
    }
  }

  const kept = keepAndClassify(logs);
  const statements = kept.map(({ log, token, kind }) => buildInsertStatement(token, log, kind));
  mkdirSync(outDir, { recursive: true });
  const files = chunkStatements(statements, STATEMENTS_PER_FILE);
  files.forEach((part, i) => writeFileSync(path.join(outDir, `part-${String(i + 1).padStart(3, '0')}.sql`), part.join('\n') + '\n'));
  const kinds = kept.reduce<Record<string, number>>((m, k) => ((m[k.kind] = (m[k.kind] ?? 0) + 1), m), {});
  console.log(`[treasury-flows] ${calls} RPC calls, ${logs.length} logs, ${kept.length} kept ${JSON.stringify(kinds)}, ` +
    `${files.length} file(s) in ${outDir}`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
