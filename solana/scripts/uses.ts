/**
 * What one key did in its transactions after a given one: mints, burns and transfers (from its own
 * accounts or another owner's), freezes, thaws, pauses, authority changes, multiplier updates, new
 * mints. Only Token-2022 instructions that name the key as authority count. At most the 1,000
 * signatures after `--since`.
 *
 *   npm run uses -- <key> --since <signature> [--mints mints.txt] [--json]
 *
 * --mints marks which mints are on your list (one per line). RPC_URL overrides the public endpoint.
 */
import { classifyTx } from '../src/core/classify.js';
import type { KeyUse, SigInfo } from '../src/core/types.js';
import { getNewSignatures, getTx, type RpcClient } from '../src/rpc.js';
import { envClient, flag, isMain, option, positional, printable, short } from './cli-common.js';

/** Pages of 1,000 signatures read back toward --since. */
const MAX_PAGES = 10;
const USAGE = 'usage: npm run uses -- <key> --since <signature> [--mints <path>] [--json]';

export async function runUses(args: string[], client: RpcClient, out: (s: string) => void, readFile: (p: string) => string = () => ''): Promise<number> {
  const [key] = positional(args, ['--since', '--mints']);
  const since = option(args, '--since');
  if (!key || !since) {
    out(USAGE);
    return 2;
  }
  const mintsFile = option(args, '--mints');
  const listed = new Set(mintsFile ? readFile(mintsFile).split(/\s+/).filter(Boolean) : []);
  // getSignaturesForAddress returns the newest 1,000 after `since`: page back toward it, up to a bound.
  const newestFirst: SigInfo[] = [];
  let before: string | undefined;
  let truncated = false;
  for (let page = 0; ; page++) {
    const got = await getNewSignatures(client, key, since, before);
    newestFirst.push(...got);
    if (got.length < 1000) break;
    if (page + 1 >= MAX_PAGES) {
      truncated = true;
      break;
    }
    before = got[got.length - 1].signature;
  }
  const sigs = newestFirst.reverse();
  const uses: KeyUse[] = [];
  for (const s of sigs) {
    const tx = await getTx(client, s.signature);
    if (tx) uses.push(...classifyTx(tx, s.signature, key, listed));
  }
  if (flag(args, '--json')) {
    out(JSON.stringify({ key, since, signatures: sigs.length, truncated, uses }, null, 2));
    return 0;
  }
  out(`${short(key)}: ${sigs.length} transactions after ${short(since)}, ${uses.length} uses${truncated ? ` (only the newest ${sigs.length}: the older ones after --since were not read; use a later --since)` : ''}`);
  for (const u of uses) {
    const when = u.block_time ? new Date(u.block_time * 1000).toISOString().slice(0, 16).replace('T', ' ') : `slot ${u.slot}`;
    const amount = u.amount ? ` ${u.amount}` : '';
    const owner = u.from_owner && u.kind.endsWith('_from_other') ? ` from an account of ${short(u.from_owner)}` : '';
    const extra = u.new_authority ? ` to ${short(u.new_authority)}` : u.detail ? ` (${printable(u.detail)})` : '';
    out(`${when} ${u.kind}${amount} ${short(u.mint)}${owner}${extra} via ${u.via}${u.failed ? ' FAILED' : ''} ${u.signature}`);
  }
  return 0;
}

if (isMain(import.meta.url, process.argv[1])) {
  const { readFileSync } = await import('node:fs');
  process.exitCode = await runUses(process.argv.slice(2), envClient(process.env), (s) => console.log(s), (p) => readFileSync(p, 'utf8'));
}
