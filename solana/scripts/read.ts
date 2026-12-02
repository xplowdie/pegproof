/**
 * Who can do what with Token-2022 mints, read from the chain now: mint and freeze authority, pause
 * authority and state, permanent delegate (it can move or burn any holder's tokens), multiplier key
 * and the multiplier in force now, transfer hook, metadata key, supply.
 *
 *   npm run read -- <mint> [<mint>…] [--json]
 *   npm run read -- --file mints.txt [--json]     (one mint per line)
 *
 * RPC_URL overrides the public endpoint (https://api.mainnet-beta.solana.com).
 */
import { effectiveMultiplier } from '../src/core/mint.js';
import { SOLANA_ADDRESS } from '../src/core/types.js';
import { readMints, type RpcClient } from '../src/rpc.js';
import { cell, envClient, flag, isMain, option, positional, short, uiAmount } from './cli-common.js';

const USAGE = 'usage: npm run read -- <mint> [<mint>…] [--json]  |  npm run read -- --file <path> [--json]';

export async function runRead(args: string[], client: RpcClient, out: (s: string) => void, readFile: (p: string) => string = () => ''): Promise<number> {
  const file = option(args, '--file');
  const mints = [...positional(args, ['--file']), ...(file ? readFile(file).split(/\s+/).filter(Boolean) : [])];
  if (mints.length === 0) {
    out(USAGE);
    return 2;
  }
  const bad = mints.filter((m) => !SOLANA_ADDRESS.test(m));
  if (bad.length) {
    out(`not a Solana address: ${bad.join(', ')}`);
    return 2;
  }
  const { slot, states: powers } = await readMints(client, mints);
  const nowSec = Date.now() / 1000;
  if (flag(args, '--json')) {
    out(JSON.stringify({ slot, mints: powers }, null, 2));
    return 0;
  }
  out(`slot ${slot}`);
  out('| Symbol | Program | Mint | Freeze | Pause (paused) | Permanent delegate | Multiplier key | Multiplier now | Transfer hook program | Supply |');
  out('|---|---|---|---|---|---|---|---|---|---|');
  for (const p of powers) {
    const paused = p.paused === null ? '' : p.paused ? ' (paused)' : ' (no)';
    out(`| ${p.symbol ? cell(p.symbol) : short(p.mint)} | ${p.program} | ${short(p.mint_authority)} | ${short(p.freeze_authority)} | ${short(p.pause_authority)}${paused} | ${short(p.permanent_delegate)} | ${short(p.multiplier_authority)} | ${effectiveMultiplier(p, nowSec) ?? '-'} | ${short(p.transfer_hook_program)} | ${uiAmount(p.supply, p.decimals)} |`);
  }
  return 0;
}

if (isMain(import.meta.url, process.argv[1])) {
  const { readFileSync } = await import('node:fs');
  process.exitCode = await runRead(process.argv.slice(2), envClient(process.env), (s) => console.log(s), (p) => readFileSync(p, 'utf8'));
}
