// `npm run registry:sync`: brings the registry in line with Robinhood's official Stock Token list
// (GET https://api.robinhood.com/rhj/assets, the data behind docs.robinhood.com/chain/contracts/).
// The collector's daily check (collector/src/robinhood-list.ts) alerts; a human runs this, reviews
// the diff, runs the tests and deploys.
//
// What it does:
//   - fetches and parses the list (fails closed on an unexpected shape), diffs it with
//     registry/data/robinhood-chain.json;
//   - onboards each new active chain-4663 address as official through onboard-tokens.ts. The list
//     is the confirmation, so no --official is needed, but the on-chain symbol and decimals must
//     equal the list's, and onboard-tokens' string, collision and known-impostor gates all apply.
//     Any refusal stops the run before a file is written;
//   - regenerates the registry outputs (registry CSV, api/public + api/src/registry.gen.ts,
//     collector/src/registry.gen.ts) the same way their own gen scripts do;
//   - prints removed, inactive and renamed tokens and invalid list entries for a human. It never
//     changes or removes an existing entry.
//
// Usage: npm run registry:sync [-- --dry-run] [--today YYYY-MM-DD]
//   --dry-run prints the diff only: no on-chain reads, no writes.

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RH_CHAIN_ID } from '../registry/src/chains.js';
import {
  ASSET_STATUS_ACTIVE,
  ROBINHOOD_ASSETS_URL,
  diffRobinhoodAssets,
  parseRobinhoodAssets,
  type RobinhoodAsset,
  type RobinhoodListFinding,
} from '../registry/src/robinhood-assets.js';
import { rpcFactsReader } from '../registry/src/verify.js';
import { onboardTokens, OnboardRefused, type VerifyFn } from '../registry/scripts/onboard-tokens.js';
import type { Address, OnchainFacts, RegistryRecord } from '../registry/src/types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'pegproof-registry-sync/1 (official token list sync)';

export interface SyncOptions {
  dryRun: boolean;
  registryDataPath: string;
  seedPath: string;
  impostorsPath: string;
  today: string;
}

export interface SyncDeps {
  fetchList: () => Promise<unknown>;
  verify: VerifyFn;
  /** Rewrites the generated registry outputs from registry/data. */
  regenerate: (log: (line: string) => void) => Promise<void>;
  log: (line: string) => void;
}

export interface SyncResult {
  findings: RobinhoodListFinding[];
  /** Lowercased addresses onboarded this run. */
  onboarded: string[];
}

/** A new token failed a check against the list or the registry gates; nothing was written. */
export class SyncRefused extends Error {
  constructor(readonly problems: readonly { address: string; reason: string }[]) {
    super('refused, no files written:\n' + problems.map((p) => `  ${p.address}: ${p.reason}`).join('\n'));
    this.name = 'SyncRefused';
  }
}

function describeFinding(f: RobinhoodListFinding, listed: Map<string, RobinhoodAsset>): string {
  switch (f.kind) {
    case 'new': {
      const a = listed.get(f.address)!;
      const inactive = a.status === ASSET_STATUS_ACTIVE ? '' : ` (listed as ${JSON.stringify(a.status)}, not onboarded)`;
      return `new official token: ${f.symbol} ${f.address} ${JSON.stringify(a.name)}${inactive}`;
    }
    case 'missing':
      return `not in Robinhood's list: ${f.ticker} ${f.address} (check by hand; not removed)`;
    case 'inactive':
      return `listed as ${JSON.stringify(f.status)}: ${f.ticker} ${f.address} (check by hand; not changed)`;
    case 'symbol':
      return `symbol mismatch: ${f.address} registry ${f.ticker}, list ${f.listSymbol} (check by hand; not changed)`;
    case 'invalid':
      return `list entry fails the string rules, not onboarded: ${f.address} (${f.reason})`;
  }
}

export async function runRegistrySync(opts: SyncOptions, deps: SyncDeps): Promise<SyncResult> {
  const { log } = deps;
  const parsed = parseRobinhoodAssets(await deps.fetchList());
  const registryData: RegistryRecord[] = JSON.parse(await readFile(opts.registryDataPath, 'utf8'));
  const refs = registryData
    .filter((r) => r.chain_id === RH_CHAIN_ID)
    .map((r) => ({ address: r.address.toLowerCase(), ticker: r.ticker }));
  const findings = diffRobinhoodAssets(parsed, refs);
  const listed = new Map(parsed.assets.map((a) => [a.address, a]));

  log(`[registry-sync] Robinhood list: ${parsed.assets.length + parsed.invalid.length} chain-${RH_CHAIN_ID} entries; registry: ${refs.length}`);
  if (findings.length === 0) {
    log('[registry-sync] the registry and the official list are in agreement. Nothing to do.');
    return { findings, onboarded: [] };
  }
  for (const f of findings) log(`[registry-sync]   ${describeFinding(f, listed)}`);

  const toOnboard = findings
    .filter((f): f is Extract<RobinhoodListFinding, { kind: 'new' }> => f.kind === 'new')
    .map((f) => listed.get(f.address)!)
    .filter((a) => a.status === ASSET_STATUS_ACTIVE);
  const forHuman = findings.filter((f) => f.kind !== 'new');
  if (forHuman.length > 0) {
    log(`[registry-sync] ${forHuman.length} finding(s) above need a human; this command never changes or removes existing entries.`);
  }

  if (opts.dryRun) {
    log('[registry-sync] --dry-run: no on-chain reads, nothing written.');
    return { findings, onboarded: [] };
  }
  if (toOnboard.length === 0) {
    log('[registry-sync] no new active official token to onboard; nothing written.');
    return { findings, onboarded: [] };
  }

  // Read each new token on-chain once; the list must agree with the chain before onboarding.
  const facts = new Map<string, OnchainFacts>();
  const problems: { address: string; reason: string }[] = [];
  for (const a of toOnboard) {
    let f: OnchainFacts;
    try {
      f = await deps.verify(a.address as Address);
    } catch (e) {
      problems.push({ address: a.address, reason: `on-chain read failed: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    facts.set(a.address, f);
    if (f.symbol !== a.symbol) problems.push({ address: a.address, reason: `on-chain symbol ${JSON.stringify(f.symbol)} differs from the list symbol ${a.symbol}` });
    if (f.decimals !== a.decimals) problems.push({ address: a.address, reason: `on-chain decimals ${f.decimals} differ from the list's ${a.decimals}` });
    if (f.name !== a.name) log(`[registry-sync] note: ${a.address} on-chain name ${JSON.stringify(f.name)} differs from the list name ${JSON.stringify(a.name)}; the on-chain name is recorded`);
  }
  if (problems.length > 0) throw new SyncRefused(problems);

  const cached: VerifyFn = async (address) => {
    const f = facts.get(address.toLowerCase());
    if (!f) throw new Error(`no on-chain facts read for ${address}`);
    return f;
  };
  let result;
  try {
    result = await onboardTokens(
      {
        candidates: toOnboard.map((a) => ({
          chainId: RH_CHAIN_ID,
          address: a.address,
          ticker: a.symbol,
          sourceUrl: ROBINHOOD_ASSETS_URL,
          sourceClass: 'docs',
          note: `listed by Robinhood (docs.robinhood.com/chain/contracts/), onboarded by registry:sync ${opts.today}`,
        })),
        official: toOnboard.map((a) => a.address),
        allowCollision: [],
        seedPath: opts.seedPath,
        registryDataPath: opts.registryDataPath,
        impostorsPath: opts.impostorsPath,
        today: opts.today,
        dryRun: false,
        log,
      },
      cached
    );
  } catch (e) {
    if (e instanceof OnboardRefused) throw new SyncRefused(e.problems);
    throw e;
  }
  if (!result.written) throw new SyncRefused(toOnboard.map((a) => ({ address: a.address, reason: 'onboard-tokens produced no record (see the log above)' })));

  const onboarded = result.records.map((r) => r.address.toLowerCase());
  await deps.regenerate(log);
  log(`[registry-sync] onboarded ${result.records.length} official token(s): ${result.records.map((r) => `${r.ticker} ${r.address}`).join(', ')}`);
  log('[registry-sync] emission attribution starts as "unknown"; attribute later with collector/scripts/attribute-emission.mjs against real ingest data.');
  log('[registry-sync] next steps:');
  log('  1. review: git diff registry/ api/public/ api/src/registry.gen.ts collector/src/registry.gen.ts');
  log('  2. test:   npm test && npx tsc --noEmit');
  log('             (cd api && npx tsc --noEmit && npm test)');
  log('             (cd collector && npx tsc --noEmit && npx vitest run)');
  log('  3. commit, then deploy: (cd collector && npm run deploy) && (cd api && npm run deploy)');
  return { findings, onboarded };
}

/** The same gen steps as the existing scripts: registry CSV, api outputs, collector registry.gen.ts. */
async function regenerateOutputs(log: (line: string) => void): Promise<void> {
  const steps: [string, string[], string][] = [
    ['npx', ['tsx', 'registry/scripts/export-csv.ts'], ROOT],
    ['npm', ['run', 'gen'], path.join(ROOT, 'api')],
    ['npm', ['run', 'gen'], path.join(ROOT, 'collector')],
  ];
  for (const [cmd, args, cwd] of steps) {
    log(`[registry-sync] ${path.relative(ROOT, cwd) || '.'}: ${cmd} ${args.join(' ')}`);
    execFileSync(cmd, args, { cwd, stdio: 'inherit' });
  }
}

async function fetchOfficialList(): Promise<unknown> {
  const res = await fetch(ROBINHOOD_ASSETS_URL, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET ${ROBINHOOD_ASSETS_URL}: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const args = process.argv.slice(2);
  const todayIdx = args.indexOf('--today');
  const today = todayIdx >= 0 ? args[todayIdx + 1] : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today ?? '')) throw new Error('--today must be YYYY-MM-DD');
  const unknown = args.filter((a, i) => a !== '--dry-run' && a !== '--today' && !(i > 0 && args[i - 1] === '--today'));
  if (unknown.length > 0) throw new Error(`unknown argument(s): ${unknown.join(' ')} (usage: npm run registry:sync [-- --dry-run] [--today YYYY-MM-DD])`);
  await runRegistrySync(
    {
      dryRun: args.includes('--dry-run'),
      registryDataPath: path.join(ROOT, 'registry/data/robinhood-chain.json'),
      seedPath: path.join(ROOT, 'registry/sources/seed-robinhood.json'),
      impostorsPath: path.join(ROOT, 'registry/data/known_impostors.json'),
      today,
    },
    {
      fetchList: fetchOfficialList,
      verify: rpcFactsReader(),
      regenerate: regenerateOutputs,
      log: (line) => process.stdout.write(line + '\n'),
    }
  );
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((err) => {
    process.stderr.write(`[registry-sync] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
