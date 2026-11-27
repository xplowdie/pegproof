// The one way tokens enter the registry: new candidates (for example addresses a treasury-mint scan
// found minting to the shared emission treasury 0xcfaece2151502da2a21d47234ae1f08618a60a94) are
// onboarded one batch at a time, never by rebuilding the whole registry (a full rebuild re-reads
// every existing entry live, and one transient RPC failure would drop a settled entry). Each new
// candidate is verified on-chain (name/symbol/decimals, never assumed), then passed through
// `buildRecords` (registry/src/build.ts). Emission is left 'unknown' (no `treasuries` entry
// passed) — real attribution is a SEPARATE, later step (collector/scripts/attribute-emission.mjs),
// run against real ingest data.
//
// IDEMPOTENT: a candidate whose (chainId, address) already exists in registry/data/robinhood-chain.json
// is skipped (never re-verified, never duplicated) — safe to re-run this script against the same
// candidates file, or a file that also includes already-onboarded addresses.
//
// OFFICIAL ONLY BY OPERATOR CONFIRMATION, PER ADDRESS: a candidate is onboarded (as official)
// only when its address is named in --official. The candidates file cannot grant that: discovery
// candidates come from Transfer(0x0, treasury) logs, which any contract can emit about itself.
// Before anything is written, each confirmed candidate's on-chain symbol must fit the registry
// ticker pattern and its name must hold no control characters or formula prefix (no override),
// and neither may collide with an official ticker/name or a known_impostors.json entry (override
// per address with --allow-collision). Any refusal exits non-zero with no files written.
//
// Usage: tsx registry/scripts/onboard-tokens.ts --candidates <path.json> --official <0xADDR[,0xADDR]>
//   [--allow-collision <0xADDR[,0xADDR]>] [--dry-run]
//   [--seed <path>] [--registry-data <path>] [--impostors <path>] [--today YYYY-MM-DD]
// Candidates file shape: { "candidates": [ { "chainId": 4663, "address": "0x...", "ticker"?: "...",
//   "sourceUrl": "...", "sourceClass"?: "docs"|"catalog", "note"?: "..." }, ... ] }

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildRecords } from '../src/build.js';
import { validateRegistry as validateRegistryRecords } from '../src/validate.js';
import { rpcFactsReader } from '../src/verify.js';
import { collisionProblems, parseAddressList, stringProblems, type OfficialRef } from '../src/onboard-checks.js';
import { tickerProblem } from '../src/onchain-strings.js';
import type { Address, Candidate, ImpostorRecord, OnchainFacts, RegistryRecord } from '../src/types.js';

export interface OnboardCandidateInput {
  chainId: number;
  address: string;
  ticker?: string;
  sourceUrl: string;
  sourceClass?: 'docs' | 'catalog';
  note?: string;
}

/** True when `existingRecords` already has an entry for (chainId, address) — the idempotency
 * guard: a candidate this test/predicate matches is skipped entirely (never re-verified over
 * RPC, never duplicated in the output). Pure, exported for direct testing. */
export function alreadyOnboarded(
  existingRecords: readonly RegistryRecord[],
  chainId: number,
  address: string
): boolean {
  const addrLower = address.toLowerCase();
  return existingRecords.some(r => r.chain_id === chainId && r.address.toLowerCase() === addrLower);
}

/**
 * Deduplicates `inputs` by (chainId, address) — case-insensitively —
 * keeping the FIRST occurrence of each and dropping later ones. `alreadyOnboarded`, above, only
 * guards against a candidate that already exists in `robinhood-chain.json`; it says nothing about
 * the SAME candidate appearing twice within one candidates file (a realistic shape: two discovery
 * scans merged into one file with overlap). Without this, a duplicated candidate would be
 * verified twice over RPC (wasted calls, confusing duplicate log lines) and handed to
 * `buildRecords` twice, producing two structurally-valid, DUPLICATE registry records —
 * `validateRegistryRecords` (registry/src/validate.ts) is a plain JSON-schema check with no
 * (chain_id, address)-uniqueness rule, so it would not catch this; both rows would be written to
 * `robinhood-chain.json`/`seed-robinhood.json`. Pure, exported for direct testing.
 */
export function dedupeCandidates(inputs: readonly OnboardCandidateInput[]): OnboardCandidateInput[] {
  const seen = new Set<string>();
  const out: OnboardCandidateInput[] = [];
  for (const c of inputs) {
    const key = `${c.chainId}:${c.address.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/** Converts one onboarding candidate into the exact raw shape registry/sources/seed-robinhood.json
 * stores per entry (see registry/src/candidates.ts's parseSeed for the shape this must match) —
 * pure, exported for direct testing. */
export function toSeedEntry(input: OnboardCandidateInput): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    ticker: input.ticker ?? null,
    address: input.address,
    chainId: input.chainId,
    official: true,
    source_class: input.sourceClass ?? 'catalog',
    source: input.sourceUrl,
  };
  if (input.note) entry.note = input.note;
  return entry;
}

export type VerifyFn = (address: Address) => Promise<OnchainFacts>;

export interface OnboardOptions {
  /** The candidates file. Ignored when `candidates` is given. */
  candidatesPath?: string;
  /** Candidates passed in memory instead of a file (scripts/registry-sync.ts). */
  candidates?: readonly OnboardCandidateInput[];
  seedPath: string;
  registryDataPath: string;
  impostorsPath: string;
  today: string;
  dryRun: boolean;
  /** Addresses the operator confirms as official (--official). Nothing else is onboarded. */
  official: readonly string[];
  /** Confirmed addresses the operator lets through despite a collision (--allow-collision). */
  allowCollision: readonly string[];
  log?: (line: string) => void;
}

export interface OnboardResult {
  written: boolean;
  records: RegistryRecord[];
  /** Candidates in the file that the operator did not confirm: skipped, not read on-chain. */
  unconfirmed: string[];
}

/** A confirmed candidate failed a gate; nothing was written. */
export class OnboardRefused extends Error {
  constructor(readonly problems: readonly { address: string; reason: string }[]) {
    super(
      'refused, no files written:\n' +
        problems.map((p) => `  ${p.address}: ${p.reason}`).join('\n') +
        '\n  (a collision can be overridden per address with --allow-collision <addr>; a malformed symbol or name cannot)'
    );
    this.name = 'OnboardRefused';
  }
}

/**
 * Onboards the operator-confirmed candidates of a candidates file. Official status comes ONLY from
 * `official` (the operator, per address), never from the file: a discovery candidate is just a
 * contract that emitted mint-shaped logs to a treasury, which any deployer can forge. Before
 * anything is written, every confirmed candidate must pass: a valid on-chain symbol and name (no
 * override), and no collision with an official ticker/name or known_impostors.json (override per
 * address with `allowCollision`). One refusal stops the whole run.
 */
export async function onboardTokens(opts: OnboardOptions, verify: VerifyFn): Promise<OnboardResult> {
  const log = opts.log ?? ((line: string) => process.stdout.write(line + '\n'));
  const source = opts.candidates ? 'the candidate list' : opts.candidatesPath;
  if (!source) throw new Error('onboardTokens: pass candidatesPath or candidates');
  const inputs: readonly OnboardCandidateInput[] =
    opts.candidates ?? (JSON.parse(await readFile(source, 'utf8')) as { candidates: OnboardCandidateInput[] }).candidates;
  const seedDoc = JSON.parse(await readFile(opts.seedPath, 'utf8'));
  const registryData: RegistryRecord[] = JSON.parse(await readFile(opts.registryDataPath, 'utf8'));
  const impostors: ImpostorRecord[] = JSON.parse(await readFile(opts.impostorsPath, 'utf8'));
  const nothing = (unconfirmed: string[]): OnboardResult => ({ written: false, records: [], unconfirmed });

  const official = new Set(opts.official.map((a) => a.toLowerCase()));
  const allowCollision = new Set(opts.allowCollision.map((a) => a.toLowerCase()));
  const inFile = new Set(inputs.map((c) => c.address.toLowerCase()));
  const strays = [...official, ...allowCollision].filter((a) => !inFile.has(a));
  if (strays.length > 0) throw new Error(`confirmed address(es) not in ${opts.candidates ? source : `the candidates file ${source}`}: ${strays.join(', ')}`);
  const strayOverrides = [...allowCollision].filter((a) => !official.has(a));
  if (strayOverrides.length > 0) throw new Error(`--allow-collision given for address(es) not confirmed with --official: ${strayOverrides.join(', ')}`);

  const deduped = dedupeCandidates(inputs);
  const duplicatesWithinInput = inputs.length - deduped.length;
  if (duplicatesWithinInput > 0) log(`[onboard-tokens] skipping ${duplicatesWithinInput} duplicate candidate(s) within ${source}`);

  const fresh = deduped.filter((c) => !alreadyOnboarded(registryData, c.chainId, c.address));
  const skipped = deduped.length - fresh.length;
  if (skipped > 0) log(`[onboard-tokens] skipping ${skipped} candidate(s) already present in ${opts.registryDataPath}`);

  const unconfirmed = fresh.filter((c) => !official.has(c.address.toLowerCase())).map((c) => c.address.toLowerCase());
  for (const a of unconfirmed) log(`[onboard-tokens] NOT onboarded (not confirmed official; pass --official ${a} after checking its provenance): ${a}`);
  const toOnboard = fresh.filter((c) => official.has(c.address.toLowerCase()));
  if (toOnboard.length === 0) {
    log('[onboard-tokens] nothing confirmed to onboard — no files written.');
    return nothing(unconfirmed);
  }

  const facts = new Map<string, OnchainFacts>();
  const verifyErrors: Record<string, string> = {};
  for (const c of toOnboard) {
    try {
      const fact = await verify(c.address as Address);
      facts.set(c.address.toLowerCase(), fact);
      // JSON.stringify: on-chain strings are attacker-chosen; never send raw escape codes to the terminal.
      log(
        `[onboard-tokens] verified ${c.address}: name=${JSON.stringify(fact.name)} symbol=${JSON.stringify(fact.symbol)} ` +
          `decimals=${fact.decimals} totalSupply=${fact.totalSupply} asOfBlock=${fact.asOfBlock}`
      );
    } catch (e) {
      // Escaped once here: a revert reason or an RPC error is chosen by someone else, and this text
      // reaches stderr twice (below, and as the PENDING reason).
      const msg = JSON.stringify(String((e as Error)?.message ?? e));
      verifyErrors[c.address.toLowerCase()] = msg;
      process.stderr.write(`[onboard-tokens] verify FAILED for ${c.address}: ${msg}\n`);
    }
  }

  // Gates, all before any write. Officials include confirmed candidates accepted earlier in this
  // run, so two new candidates with one symbol collide with each other.
  const problems: { address: string; reason: string }[] = [];
  const officials: OfficialRef[] = registryData.map((r) => ({ ticker: r.ticker, name: r.name, address: r.address, chain_id: r.chain_id }));
  for (const c of toOnboard) {
    const addr = c.address.toLowerCase();
    const f = facts.get(addr);
    if (!f) continue; // verification failed: lands in pending below, never written
    const hard = stringProblems(f.symbol, f.name);
    if (c.ticker !== undefined) {
      const p = tickerProblem(c.ticker);
      if (p) hard.push(`candidates-file ${p}`);
    }
    const soft = collisionProblems(addr, f.symbol, f.name, officials, impostors);
    for (const reason of hard) problems.push({ address: c.address, reason });
    if (allowCollision.has(addr)) {
      for (const reason of soft) log(`[onboard-tokens] OVERRIDDEN by --allow-collision ${addr}: ${reason}`);
    } else {
      for (const reason of soft) problems.push({ address: c.address, reason });
    }
    officials.push({ ticker: f.symbol, name: f.name, address: addr, chain_id: c.chainId });
  }
  if (problems.length > 0) throw new OnboardRefused(problems);

  const candidates: Candidate[] = toOnboard.map((c) => ({
    chainId: c.chainId,
    address: c.address as Address,
    ticker: c.ticker,
    hintOfficial: true, // operator-confirmed above, per address
    source: 'seed',
    sourceUrl: c.sourceUrl,
    sourceClass: c.sourceClass ?? 'catalog',
  }));

  // treasuries: {} -> every new record lands with emission_mechanism='unknown', treasury_addresses=[]
  // and redemption_addresses=[] (buildRecords' own defaults) — real attribution is a later, separate
  // step against real ingest data, never guessed here.
  const out = buildRecords({ candidates, facts, treasuries: {}, today: opts.today, verifyErrors });

  if (out.pending.length > 0) {
    for (const p of out.pending) process.stderr.write(`[onboard-tokens] PENDING (not onboarded): ${p.address} — ${p.reason}\n`);
  }
  if (out.records.length === 0) {
    log('[onboard-tokens] no records produced (every candidate failed verification or landed in pending) — no files written.');
    return nothing(unconfirmed);
  }

  const mergedRegistry = [...registryData, ...out.records];
  const check = validateRegistryRecords(mergedRegistry);
  if (!check.ok) {
    throw new Error(`ABORT: merged registry fails schema validation — no files written.\n${check.errors.join('\n')}`);
  }

  log(`[onboard-tokens] ${out.records.length} new record(s): ${out.records.map((r) => `${r.ticker} (${r.address})`).join(', ')}`);

  if (opts.dryRun) {
    log('[onboard-tokens] --dry-run: not writing files.');
    return { written: false, records: out.records, unconfirmed };
  }

  const recorded = new Set(out.records.map((r) => r.address.toLowerCase()));
  for (const c of toOnboard) {
    if (!recorded.has(c.address.toLowerCase())) continue; // failed verification -> not added to seed either
    seedDoc.tokens.push(toSeedEntry(c));
  }

  await writeFile(opts.seedPath, JSON.stringify(seedDoc, null, 2) + '\n', 'utf8');
  await writeFile(opts.registryDataPath, JSON.stringify(mergedRegistry, null, 2) + '\n', 'utf8');
  log(`[onboard-tokens] wrote ${opts.seedPath} and ${opts.registryDataPath}. Next: run \`npm run gen\` in collector/.`);
  return { written: true, records: out.records, unconfirmed };
}

const USAGE =
  'usage: tsx onboard-tokens.ts --candidates <path.json> --official <0xADDR[,0xADDR]> [--allow-collision <0xADDR[,0xADDR]>] ' +
  '[--dry-run] [--seed <path>] [--registry-data <path>] [--impostors <path>] [--today YYYY-MM-DD]';

async function main() {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const candidatesPath = getFlag('--candidates');
  if (!candidatesPath) {
    process.stderr.write(`[onboard-tokens] ${USAGE}\n`);
    process.exit(1);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  await onboardTokens(
    {
      candidatesPath,
      seedPath: getFlag('--seed') ?? path.resolve(here, '../sources/seed-robinhood.json'),
      registryDataPath: getFlag('--registry-data') ?? path.resolve(here, '../data/robinhood-chain.json'),
      impostorsPath: getFlag('--impostors') ?? path.resolve(here, '../data/known_impostors.json'),
      today: getFlag('--today') ?? new Date().toISOString().slice(0, 10),
      dryRun: args.includes('--dry-run'),
      official: parseAddressList(getFlag('--official'), '--official'),
      allowCollision: parseAddressList(getFlag('--allow-collision'), '--allow-collision'),
    },
    rpcFactsReader()
  );
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch(err => {
    process.stderr.write(`[onboard-tokens] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
