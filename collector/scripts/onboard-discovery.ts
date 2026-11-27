#!/usr/bin/env -S npx tsx
// From "discovery alert fired" to "token in registry + history backfilled", in two runs:
//
//   RUN 1 (review):  npx tsx collector/scripts/onboard-discovery.ts --min-mints 10
//     1. reads discovery_candidates from remote D1 (spawns `npx wrangler d1 execute pegproof
//        --remote --json`), filters mint_count >= --min-mints (default 10),
//     2. reads each candidate's name/symbol on-chain and prints, per address: mint_count, blocks,
//        on-chain name and symbol (escaped), and any collision with an official ticker/name or a
//        known impostor, or a symbol/name that onboarding would refuse outright,
//     3. writes the candidates JSON, then STOPS. Nothing is onboarded.
//
//   RUN 2 (onboard): ... --confirm 0xADDR[,0xADDR] [--allow-collision 0xADDR[,0xADDR]] [--dry-run]
//     only the confirmed addresses are written to the candidates JSON and handed to
//     `registry/scripts/onboard-tokens.ts --official <confirmed>` (which refuses, writing nothing,
//     on a collision not covered by --allow-collision or on a malformed symbol/name); then
//     `npm run gen` in collector/, then the backfill-token-history.ts commands are PRINTED (the
//     operator runs them + applies the SQL — backfill stays a human-reviewed apply).
//
// WHY TWO RUNS: discovery only proves a contract emitted Transfer(0x0, known treasury) logs, and a
// contract can emit those about itself for a few cents of gas. A candidate is a lead, not evidence
// of a Robinhood token: before --confirm, the operator checks provenance the logs cannot forge
// (deployer/factory, an issuer listing, bytecode matching a known official token).
//
// NO --from-block IN THE PRINTED COMMAND, DELIBERATELY: backfill-token-history.ts's own doc
// comment already documents why guessing one is risky (a live check against GLD found real
// transfer history ~23 MILLION blocks before the activity that got it noticed) — `first_block`
// here is only the first mint THIS discovery scan happened to observe, not necessarily the
// token's true first-ever activity. Letting the backfill's own findActivityStartBlock search run
// (verified correct, see that script's own doc comment) is the safe default; the operator can add
// --from-block themselves, informed by discovery_candidates' own first_block (surfaced below in
// the candidate list this script prints), if they want to bound it to just the discovery window.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { RH_CHAIN_ID } from '../../registry/src/chains.js';
import { rpcFactsReader } from '../../registry/src/verify.js';
import {
  collisionProblems, parseAddressList, stringProblems, type ImpostorRef, type OfficialRef,
} from '../../registry/src/onboard-checks.js';
import type { Address, OnchainFacts } from '../../registry/src/types.js';
import type { OnboardCandidateInput } from '../../registry/scripts/onboard-tokens.js';

const DEFAULT_MIN_MINTS = 10;

/** One row of `discovery_candidates` (schema.sql) — exactly the columns this script SELECTs. */
export interface DiscoveryCandidateRow {
  address: string;
  first_block: number;
  last_block: number;
  mint_count: number;
  first_seen_at: string;
}

/** `OnboardCandidateInput` (onboard-tokens.ts's own CLI contract) plus the raw discovery fields —
 * the extra fields are harmless in the JSON handed to onboard-tokens.ts (it only reads its own
 * declared fields) and are what this script's own Step 5 uses to print a useful per-candidate
 * `first_block` hint alongside the backfill command. */
export interface DiscoveryOnboardCandidate extends OnboardCandidateInput {
  firstBlock: number;
  lastBlock: number;
  mintCount: number;
}

/**
 * Converts `discovery_candidates` rows into onboarding candidates — filters to
 * `mint_count >= minMints` (the operator's own confidence threshold: "repeatedly minted, not
 * noise"). `sourceUrl` is the chain explorer's address page (robinhoodchain.blockscout.com, the
 * explorer Robinhood's docs name) because the discovery evidence
 * IS the on-chain activity itself, not a separate document. Pure, exported for direct testing —
 * this is the one piece of the pipeline that must never shell out to wrangler.
 */
export function candidatesFromDiscoveryRows(
  rows: readonly DiscoveryCandidateRow[],
  minMints: number
): DiscoveryOnboardCandidate[] {
  return rows
    .filter((r) => r.mint_count >= minMints)
    .map((r) => ({
      chainId: RH_CHAIN_ID,
      address: r.address,
      sourceUrl: `https://robinhoodchain.blockscout.com/address/${r.address}`,
      sourceClass: 'catalog',
      note: `discovery_candidates: blocks ${r.first_block}-${r.last_block}, mint_count=${r.mint_count}, first_seen_at=${r.first_seen_at}`,
      firstBlock: r.first_block,
      lastBlock: r.last_block,
      mintCount: r.mint_count,
    }));
}

/** Parses `wrangler d1 execute ... --json`'s output — an array with one entry per statement
 * executed, each `{ results, success, meta }` (a bare `{ results, ... }` is also accepted
 * defensively, in case a future wrangler version stops wrapping a single-statement run in an
 * array). Not exported/tested directly (not pure — its whole job is decoding a specific external
 * tool's output shape); `candidatesFromDiscoveryRows`, above, is what's pure and tested. */
function parseWranglerRows<T>(rawOutput: string): T[] {
  const parsed: unknown = JSON.parse(rawOutput);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return (first as { results?: T[] } | undefined)?.results ?? [];
}

/**
 * Builds the exact, directly-runnable backfill command this script prints in Step 5 — pure and
 * exported specifically so a rename of backfill-token-history.ts (or a change to how it's
 * invoked) breaks a committed test loudly instead of silently shipping a stale, unrunnable
 * command (a prior version of this file hardcoded
 * `node collector/scripts/backfill-token-history.mjs` at the two print sites below, which survived
 * that script's rename to `.ts`/`npx tsx` unnoticed — `node` cannot run a `.ts` file at
 * all, and `test/onboard-discovery.test.ts` only ever exercised `candidatesFromDiscoveryRows`, never
 * this printed string). `toBlock` is `undefined` when the cursor lookup (Step 5's own `try`) failed
 * — falls back to a manual-lookup instruction for that one argument, but the command's INVOCATION
 * itself (`npx tsx .../backfill-token-history.ts`) is never in question either way.
 */
export function buildBackfillCommand(addresses: readonly string[], toBlock: number | undefined): string {
  const toBlockArg =
    toBlock !== undefined
      ? String(toBlock)
      : '<run: wrangler d1 execute pegproof --remote --command "SELECT last_block FROM cursors">';
  return `npx tsx collector/scripts/backfill-token-history.ts --addresses ${addresses.join(',')} --to-block ${toBlockArg}`;
}

/**
 * The mandatory final-step reminder this script prints right after the backfill command itself
 * WHY: a historical backfill's rows land in `events`
 * but NEVER `events_buckets` on their own — materializeTick's phase 1 (collector/src/materialize.ts)
 * is entirely queue-driven, backfill-token-history.ts deliberately writes no `ingest_dirty` markers
 * (see that script's own module doc comment), and the blocks it backfills sit below the live
 * cursor, so no future tick ever marks them dirty either. The ONLY path from backfilled rows into
 * `events_buckets` is a manual re-run of `backfill-buckets.ts` against a FRESH `events` dump taken
 * AFTER the backfill SQL is applied. Skipping this step lets the newly onboarded token publish
 * `ledger_coverage_7d='complete'` (capped only by the unprocessed `ingest_dirty` queue tail, which
 * backfilled rows never touch) alongside `events_24h`/`events_7d` counts that are silently short of
 * its real historical activity — a WRONG public fact, not a stale one. Pure and exported (same
 * reasoning as `buildBackfillCommand` above) so an edit to this reminder stays covered by a
 * committed test rather than only living in prose this script prints.
 */
export function buildBackfillBucketsReminder(): string {
  return (
    "IMPORTANT — after applying the backfill SQL above, re-run `npx tsx collector/scripts/backfill-buckets.ts` " +
    'against a FRESH events dump (taken AFTER the backfill SQL is applied): historical rows reach `events` but ' +
    'never `events_buckets` on their own (backfill-token-history.ts writes no ingest_dirty markers, and the ' +
    "backfilled blocks sit below the live cursor, so no tick ever marks them dirty either). Skipping this makes " +
    "this token publish ledger_coverage='complete' with events_24h/events_7d counts that are silently short." +
    " Until both are applied, this token's full-history check also publishes 'does not reconcile', " +
    'with a difference equal to the supply issued before collection began: the truth about a ledger ' +
    'that is missing its early history.'
  );
}

/** One candidate as the operator sees it before deciding: the discovery numbers, what the
 * contract says about itself on-chain, and every reason to doubt it. */
export interface CandidateReview {
  candidate: DiscoveryOnboardCandidate;
  facts?: OnchainFacts;
  readError?: string;
  /** Collisions with official tokens / known impostors (overridable per address). */
  collisions: string[];
  /** Malformed on-chain symbol/name (never onboardable). */
  malformed: string[];
}

/** Everything main() reaches outside this process, injectable so tests never touch D1, the chain
 * or a child process. */
export interface OnboardDiscoveryDeps {
  readDiscoveryRows: () => DiscoveryCandidateRow[];
  readFacts: (address: string) => Promise<OnchainFacts>;
  registry: readonly OfficialRef[];
  impostors: readonly ImpostorRef[];
  /** Writes the candidates JSON and returns its path. */
  writeCandidatesFile: (json: string) => string;
  runOnboardTokens: (argv: string[]) => void;
  runGen: () => void;
  readCursor: () => number | undefined;
  out: (text: string) => void;
}

export async function reviewCandidates(
  candidates: readonly DiscoveryOnboardCandidate[],
  deps: Pick<OnboardDiscoveryDeps, 'readFacts' | 'registry' | 'impostors'>
): Promise<CandidateReview[]> {
  const reviews: CandidateReview[] = [];
  for (const candidate of candidates) {
    try {
      const facts = await deps.readFacts(candidate.address);
      reviews.push({
        candidate,
        facts,
        collisions: collisionProblems(candidate.address, facts.symbol, facts.name, deps.registry, deps.impostors),
        malformed: stringProblems(facts.symbol, facts.name),
      });
    } catch (e) {
      reviews.push({ candidate, readError: e instanceof Error ? e.message : String(e), collisions: [], malformed: [] });
    }
  }
  return reviews;
}

/** One review as printed lines. On-chain strings go through JSON.stringify: they are chosen by the
 * contract's deployer and may hold terminal escape codes. */
export function formatReview(r: CandidateReview): string {
  const c = r.candidate;
  const head = `  ${c.address}  mint_count=${c.mintCount}  blocks ${c.firstBlock}-${c.lastBlock}`;
  const onchain = r.facts
    ? `    on-chain name=${JSON.stringify(r.facts.name)} symbol=${JSON.stringify(r.facts.symbol)} decimals=${r.facts.decimals} totalSupply=${r.facts.totalSupply}`
    : `    on-chain read FAILED: ${JSON.stringify(r.readError ?? '')}`;
  const flags = [
    ...r.malformed.map((m) => `    REFUSED (malformed, not onboardable): ${m}`),
    ...r.collisions.map((m) => `    COLLISION: ${m}`),
  ];
  if (r.facts && flags.length === 0) flags.push('    no collision with an official ticker/name or a known impostor');
  return [head, onchain, ...flags].join('\n') + '\n';
}

/**
 * The whole run. Without --confirm it stops after writing the candidates file and printing the
 * review: discovery only proves that a contract emitted Transfer(0x0, treasury) logs, which any
 * deployer can emit about their own contract, so the operator must check each address's
 * provenance (deployer, issuer listing) and name it. With --confirm, only the confirmed addresses
 * are written to the candidates file and handed to onboard-tokens.ts, as --official.
 */
export async function runOnboardDiscovery(args: readonly string[], deps: OnboardDiscoveryDeps): Promise<void> {
  const getFlag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const minMints = getFlag('--min-mints') ? Number(getFlag('--min-mints')) : DEFAULT_MIN_MINTS;
  const dryRun = args.includes('--dry-run');
  const confirm = parseAddressList(getFlag('--confirm'), '--confirm');
  const allowCollision = parseAddressList(getFlag('--allow-collision'), '--allow-collision');
  const notConfirmed = allowCollision.filter((a) => !confirm.includes(a));
  if (notConfirmed.length > 0) throw new Error(`--allow-collision given for address(es) not in --confirm: ${notConfirmed.join(', ')}`);
  const out = deps.out;

  // 1. Read discovery_candidates.
  out('[onboard-discovery] reading discovery_candidates from remote D1...\n');
  const rows = deps.readDiscoveryRows();
  out(`[onboard-discovery] ${rows.length} discovery_candidates row(s); filtering mint_count >= ${minMints}...\n`);
  const candidates = candidatesFromDiscoveryRows(rows, minMints);
  if (candidates.length === 0) {
    out('[onboard-discovery] no candidate meets the mint-count threshold — nothing to onboard.\n');
    return;
  }
  const known = new Set(candidates.map((c) => c.address.toLowerCase()));
  const unknown = confirm.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    throw new Error(`--confirm: ${unknown.join(', ')} is not a discovery candidate above mint_count ${minMints} — nothing onboarded`);
  }

  // 2. Review: on-chain name/symbol and collisions, for the operator to judge.
  const selected = confirm.length > 0 ? candidates.filter((c) => confirm.includes(c.address.toLowerCase())) : candidates;
  const reviews = await reviewCandidates(selected, deps);
  out(`[onboard-discovery] ${selected.length} candidate(s)${confirm.length > 0 ? ' confirmed' : ' above threshold'}:\n`);
  for (const r of reviews) out(formatReview(r));

  // 3. Candidates file: onboard-tokens.ts's own documented shape only.
  const onboardInputs: OnboardCandidateInput[] = selected.map(
    ({ chainId, address, ticker, sourceUrl, sourceClass, note }) => ({ chainId, address, ticker, sourceUrl, sourceClass, note })
  );
  const candidatesPath = deps.writeCandidatesFile(JSON.stringify({ candidates: onboardInputs }, null, 2) + '\n');
  out(`[onboard-discovery] wrote ${candidatesPath}\n`);

  if (confirm.length === 0) {
    out(
      '[onboard-discovery] STOP: nothing onboarded. Mint logs to a treasury can be emitted by any contract, so a\n' +
        '  candidate is not evidence of a Robinhood token. Check each address independently (deployer/factory,\n' +
        '  issuer listing, bytecode against a known official token), then re-run naming the genuine ones:\n' +
        `  npx tsx collector/scripts/onboard-discovery.ts --min-mints ${minMints} --confirm 0xADDR[,0xADDR]\n` +
        '  (add --allow-collision 0xADDR only for a confirmed address whose COLLISION above you have checked)\n'
    );
    return;
  }

  const onboardArgv = ['--candidates', candidatesPath, '--official', confirm.join(',')];
  if (allowCollision.length > 0) onboardArgv.push('--allow-collision', allowCollision.join(','));

  if (dryRun) {
    out('[onboard-discovery] --dry-run: stopping here. Would otherwise run:\n');
    out(`  npx tsx registry/scripts/onboard-tokens.ts ${onboardArgv.join(' ')}\n`);
    out('  npm run gen (in collector/)\n');
    out('  ...then print the backfill-token-history.ts command(s) for the new token(s).\n');
    return;
  }

  // 4. Onboard into the registry (idempotent there; refuses, writing nothing, on any collision or
  // malformed symbol/name).
  out('[onboard-discovery] onboarding the confirmed candidate(s) into the registry...\n');
  deps.runOnboardTokens(onboardArgv);

  // 5. Regenerate the collector's compiled registry seed so the new token(s) are tracked.
  out('[onboard-discovery] regenerating collector registry seed (npm run gen)...\n');
  deps.runGen();

  // 6. Print the exact backfill command(s) — needs the collector's current cursor as --to-block
  // (backfill-token-history.ts deliberately never reads this itself; see its own doc comment).
  out('[onboard-discovery] onboarded. Resolving the current cursor for the backfill --to-block...\n');
  const toBlock = deps.readCursor();
  out('[onboard-discovery] next: review + run the backfill for the new token(s), then apply its output SQL:\n');
  out(`  ${buildBackfillCommand(selected.map((c) => c.address), toBlock)}\n`);
  for (const c of selected) {
    out(`    (${c.address}: discovery first_block=${c.firstBlock} — pass --from-block yourself to bound the search to this window)\n`);
  }
  out(`  ${buildBackfillBucketsReminder()}\n`);
}

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const collectorDir = path.resolve(here, '..'); // collector/ — wrangler's config (wrangler.jsonc) lives here
  const onboardTokensPath = path.resolve(here, '../../registry/scripts/onboard-tokens.ts');
  const registryData = path.resolve(here, '../../registry/data');
  const readFacts = rpcFactsReader();
  const d1 = (sql: string) =>
    execFileSync('npx', ['wrangler', 'd1', 'execute', 'pegproof', '--remote', '--json', '--command', sql], { cwd: collectorDir, encoding: 'utf8' });

  await runOnboardDiscovery(process.argv.slice(2), {
    readDiscoveryRows: () =>
      parseWranglerRows<DiscoveryCandidateRow>(d1('SELECT address, first_block, last_block, mint_count, first_seen_at FROM discovery_candidates')),
    readFacts: (address) => readFacts(address as Address),
    registry: JSON.parse(readFileSync(path.join(registryData, 'robinhood-chain.json'), 'utf8')),
    impostors: JSON.parse(readFileSync(path.join(registryData, 'known_impostors.json'), 'utf8')),
    writeCandidatesFile: (json) => {
      const p = path.join(mkdtempSync(path.join(tmpdir(), 'onboard-discovery-')), 'candidates.json');
      writeFileSync(p, json, 'utf8');
      return p;
    },
    runOnboardTokens: (argv) => execFileSync('npx', ['tsx', onboardTokensPath, ...argv], { stdio: 'inherit' }),
    runGen: () => execFileSync('npm', ['run', 'gen'], { cwd: collectorDir, stdio: 'inherit' }),
    readCursor: () => {
      try {
        return parseWranglerRows<{ last_block: number }>(d1('SELECT last_block FROM cursors WHERE id = 1'))[0]?.last_block;
      } catch (e) {
        process.stderr.write(`[onboard-discovery] cursor lookup failed (${e instanceof Error ? e.message : String(e)}) — printing a command without --to-block below.\n`);
        return undefined;
      }
    },
    out: (text) => process.stdout.write(text),
  });
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => {
    process.stderr.write(`[onboard-discovery] ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
