#!/usr/bin/env node
// Emission-address attribution: derives which on-chain address is a token's
// observed EMISSION address (where its mints land) from already-ingested/classified D1 data,
// and writes the result into the registry's evidentiary source file
// (registry/sources/treasuries.json) plus patches the built registry
// (registry/data/robinhood-chain.json) so collector/scripts/gen-registry.ts can regenerate
// collector/src/registry.gen.ts from it.
//
// WHY THIS EXISTS (production incident): the registry only has an explicit
// treasury for 3/192 tokens (ADBE, AVGO, QCOM — hand-verified: all three mint to one shared
// address whose inflow equals its outflow exactly over a 7-day window). Every other token's
// mint/treasury-outflow events fall through ingest.ts's classify() to the 'transfer' fallback,
// which feeds NO detector (R1: issue/redeem/mint/burn; R0: treasury/zero flows; R3: treasury
// outflows; R5: mints) — so 189 tokens'
// emission activity is currently invisible to every rule that isn't R0/R4 (which read
// balance_snapshots/events directly, not the kind classification). Publishing issue/redeem
// numbers today would be FALSE for those 189 tokens.
//
// THE RULE (declarative, pure — see attributeEmission below): the address receiving >=95% of a
// token's mint-destination volume, across >=10 mint events, becomes that token's OBSERVED
// emission address. Below either threshold, the token is left 'unknown' — nothing is forced.
// Vocabulary discipline: this script and everything it writes says "observed emission address",
// never "official treasury" — a share-of-mints pattern is evidence, not an issuer confirmation.
//
// BURN-ORIGIN ATTRIBUTION (redemption side): production ingest since the emission-attribution
// run above found that ALL 1,718 burn-kind events in the ledger originate (from_addr) from a
// SECOND operational address (a dedicated burner/redemption contract) that is distinct from the
// mint-destination address above — and R2 (`collector/src/detect-rules.ts`) correctly flags every
// one of those as "burn outside known treasuries" (385 anomalies across 87 tokens), because that
// address is absent from `treasury_addresses`. THE RULE IS SYMMETRIC (see attributeBurnOrigin
// below): the address ORIGINATING (from_addr) >=95% of a token's burn-kind events, across >=10
// burn events, becomes that token's observed REDEMPTION address — same two thresholds, reused
// verbatim, not re-tuned.
//
// Emission and redemption are separate roles: this pass now writes into a NEW,
// disjoint `redemption_addresses` field instead of appending to `treasury_addresses` — the
// original burn-origin pass (2026-09-07) DID append to `treasury_addresses`, on the reasoning that array's
// real semantics was just "known operational addresses"; the vocabulary/R0a/R2 requirements
// adopted since need the two roles kept separate on disk, not just in prose
// (public vocabulary distinguishes "issued from" vs "redeemed through"; R0a's treasury_balance
// must mean ONLY emission; R2's explanations must name which role an address plays). The 52
// entries the original burn-origin pass already produced were migrated once, out of band (see
// collector/scripts/migrate-redemption-split.mjs) — this script's OWN behavior is updated here so
// every future run already writes to the correct field, needing no further migration. Still: (1)
// ingest.ts's classify() recognizes user->redemption-address transfers as 'redeem' (now via the
// dedicated redemption set, not the treasury set) instead of the invisible 'transfer' fallback —
// the same coverage improvement as before; (2) R2 stops mis-flagging the now-explained burns
// (checks both treasury AND redemption sets). A token's EXISTING emission entry (mechanism +
// original evidence) is never overwritten by this — the burn address is only ever ADDED to its
// `redemption_addresses` list, with its own evidence sentence appended to the shared `evidence`
// string. A token with no emission entry at all but whose burns clear the threshold gets a NEW
// entry (`emission_mechanism: 'unknown'`, empty `treasury_addresses` — burn concentration is
// redemption evidence, not emission evidence, so it must never masquerade as a 'treasury'
// emission claim).
//
// DATA SOURCE (two modes — documented, not just implemented, to justify
// the choice):
//   --dump <path>   Reads a JSON file shaped `{ mintStats, totals, transferGroups, burnStats }`
//                    (see the exact query text and shape in DATA SHAPE below; `burnStats` is
//                    optional for backward compatibility with dumps saved before the burn-origin pass above
//                    — treated as `[]`, i.e. no burn-origin attribution runs). This is the
//                    PRIMARY, preferred mode: fully deterministic, reviewable before it touches
//                    any file, and needs no live credentials — the same reasoning
//                    ingest-relay.mjs's "IP class the public RPC doesn't rate-limit" design
//                    already established for this project: don't couple a script's correctness to
//                    a live session that may not be available (or authenticated) wherever this
//                    actually runs.
//   --remote        Shells out to `wrangler d1 execute <db> --remote --json --command "<sql>"`
//                    four times (one per query below) and assembles the same shape in memory.
//                    Convenience for an operator who already has wrangler authenticated; requires
//                    write-free (read-only SELECTs), so it's safe even while D1 writes are
//                    blocked. Pass --save-dump <path> to also persist the assembled JSON, so a
//                    --remote run can be reviewed/replayed later via --dump without re-querying.
//
// DATA SHAPE (`--dump` file, or what `--remote` assembles):
//   {
//     "mintStats": [ { "token_id": 7, "address": "0x...", "to_addr": "0x...", "cnt": 21,
//                       "from_block": 100, "to_block": 5000 }, ... ],
//     "totals": { "total_events": 26400, "transfer_events": 10400 },
//     "transferGroups": [ { "token_id": 7, "from_addr": "0x...", "to_addr": "0x...", "cnt": 19 }, ... ],
//     "burnStats": [ { "token_id": 7, "address": "0x...", "from_addr": "0x...", "cnt": 14,
//                       "from_block": 200, "to_block": 6000 }, ... ]
//   }
// Exact SQL for each (also what --remote runs verbatim):
//   mintStats:      SELECT e.token_id, t.address, e.to_addr, COUNT(*) as cnt,
//                      MIN(e.block) as from_block, MAX(e.block) as to_block
//                    FROM events e JOIN tokens t ON t.id = e.token_id
//                    WHERE e.kind = 'mint' GROUP BY e.token_id, e.to_addr
//   totals:         SELECT (SELECT COUNT(*) FROM events) as total_events,
//                      (SELECT COUNT(*) FROM events WHERE kind = 'transfer') as transfer_events
//   transferGroups: SELECT token_id, from_addr, to_addr, COUNT(*) as cnt
//                    FROM events WHERE kind = 'transfer' GROUP BY token_id, from_addr, to_addr
//   burnStats:      SELECT e.token_id, t.address, e.from_addr, COUNT(*) as cnt,
//                      MIN(e.block) as from_block, MAX(e.block) as to_block
//                    FROM events e JOIN tokens t ON t.id = e.token_id
//                    WHERE e.kind = 'burn' GROUP BY e.token_id, e.from_addr
//
// SANITY CHECK: before writing anything, this script PROJECTS what the
// remaining `transfer`-kind share would be after the backfill this run recommends (see
// projectTransferShareAfterBackfill) — a transfer event reclassifies exactly when its
// from_addr/to_addr matches THAT token's newly-attributed address. If the projected share is
// still >=5%, the EMISSION-side write is skipped (a WARNING is printed; no treasury_addresses/
// emission_mechanism changes from the mint pass) rather than landing a rule whose own numbers say
// it didn't fix the problem it exists for. This gate applies ONLY to the
// emission/mint side — it used to abort the ENTIRE script (exit 1, no files written at all), which
// also silently discarded the independent burn-origin/redemption pass below every time the
// mint-side numbers alone didn't clear 5%. The burn-origin pass now always runs and writes
// regardless of this gate (see computeAttributions' own doc comment for the full mechanics). NOTE:
// the projection itself is fed only the emission-side attributions (mint), exactly as when it was
// written — it does not (yet) count reclassification the burn-origin attribution would also
// cause, so it is, if anything, conservative (may project a slightly higher remaining transfer
// share than the true combined effect) rather than unsafe.
//
// WHAT THIS SCRIPT DOES NOT DO: it never touches the `events` table itself (the backfill
// UPDATEs) — those are a separate, explicit step an operator runs against remote D1 once ready
// (see the module's own output for the exact commands). It never overwrites an existing
// registry/sources/treasuries.json entry's emission_mechanism or original evidence (ADBE/AVGO/
// QCOM's hand-verified, conservation-of-mass evidence, and every mint-attributed entry's evidence,
// stay exactly as written) — burn-origin attribution only ever ADDS an address (plus its own
// appended evidence sentence) to `treasury_addresses`, never replaces what's there.
//
// Node >=20, zero dependencies (native fetch/fs/child_process), same style as ingest-relay.mjs.

import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const execFileAsync = promisify(execFile);

// Matches registry/src/chains.ts's RH_CHAIN_ID — duplicated here rather than imported, since
// that file is TypeScript and this script is a standalone, zero-build .mjs (same "small enough
// to duplicate" precedent the collector codebase already uses for cross-module constants).
const CHAIN_ID = 4663;

export const MIN_MINT_SHARE = 0.95;
export const MIN_MINT_EVENTS = 10;
export const MAX_TRANSFER_SHARE_AFTER_BACKFILL = 0.05;
/**
 * Robinhood's two known emission addresses, counted as one set when no single address clears the
 * thresholds. They are EIP-1167 clones of one implementation, minted to by the same operator, and the
 * second replaced the first: a token minted before and after the switch splits its mints between
 * them, so neither alone reaches MIN_MINT_SHARE. Only these two ever join the set; an unknown
 * destination never does.
 */
export const ROBINHOOD_EMISSION_ADDRESSES = [
  '0xcfaece2151502da2a21d47234ae1f08618a60a94',
  '0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616',
];

/**
 * Shared core of the dominant-address rule (both the emission/mint-destination and the
 * burn-origin/redemption variants below are the exact same share+floor test over a token's
 * event groups — they only differ in WHICH address field each group is keyed by). `addrKey`:
 * the property name on each group holding the candidate address (`'to_addr'` for mint
 * destinations, `'from_addr'` for burn origins). Returns the winning address + its stats, or
 * `null` when no group clears BOTH thresholds (share and absolute event count) — the caller
 * leaves that token unattributed.
 */
function attributeDominantAddress(groups, addrKey) {
  if (!groups || groups.length === 0) return null;
  const totalCount = groups.reduce((sum, g) => sum + g.cnt, 0);
  if (totalCount === 0) return null;
  const winner = groups.reduce((best, g) => (g.cnt > best.cnt ? g : best), groups[0]);
  const share = winner.cnt / totalCount;
  if (winner.cnt < MIN_MINT_EVENTS || share < MIN_MINT_SHARE) return null;
  return {
    address: winner[addrKey],
    count: winner.cnt,
    totalCount,
    share,
    fromBlock: winner.from_block,
    toBlock: winner.to_block,
  };
}

/**
 * Pure attribution rule. `groups`: one token's mint-destination groups — every distinct `to_addr`
 * that has received at least one `kind='mint'` event for this token, with its own count and
 * block range (i.e. one row of `mintStats` per `to_addr`, already scoped to one `token_id` by the
 * caller). Returns the winning address + its stats, or `null` when no group clears BOTH
 * thresholds (share and absolute event count) — the caller leaves that token unattributed.
 */
export function attributeEmission(groups) {
  const single = attributeDominantAddress(groups, 'to_addr');
  return single ? { ...single, addresses: [single.address] } : attributeKnownSet(groups);
}

/**
 * The fallback when no single destination clears the thresholds: the mints that went to
 * ROBINHOOD_EMISSION_ADDRESSES, counted together against the same two thresholds. Returns the
 * members that received mints, oldest first, with each one's own count for the evidence text.
 */
function attributeKnownSet(groups) {
  if (!groups || groups.length === 0) return null;
  const totalCount = groups.reduce((sum, g) => sum + g.cnt, 0);
  const members = groups.filter((g) => ROBINHOOD_EMISSION_ADDRESSES.includes(g.to_addr.toLowerCase()));
  const count = members.reduce((sum, g) => sum + g.cnt, 0);
  if (totalCount === 0 || count < MIN_MINT_EVENTS || count / totalCount < MIN_MINT_SHARE) return null;
  const oldestFirst = [...members].sort((a, b) => a.from_block - b.from_block);
  const top = members.reduce((best, g) => (g.cnt > best.cnt ? g : best), members[0]);
  return {
    address: top.to_addr,
    addresses: oldestFirst.map((g) => g.to_addr),
    count,
    totalCount,
    share: count / totalCount,
    fromBlock: Math.min(...members.map((g) => g.from_block)),
    toBlock: Math.max(...members.map((g) => g.to_block)),
    viaKnownSet: true,
    parts: oldestFirst.map((g) => ({ address: g.to_addr, count: g.cnt, fromBlock: g.from_block, toBlock: g.to_block })),
  };
}

/**
 * Pure attribution rule — burn-origin / redemption-address symmetric counterpart to
 * attributeEmission (burn attribution). `groups`: one token's burn-origin groups — every
 * distinct `from_addr` that has originated at least one `kind='burn'` event for this token, with
 * its own count and block range (one row of `burnStats` per `from_addr`, already scoped to one
 * `token_id` by the caller). Same thresholds as emission (MIN_MINT_SHARE, MIN_MINT_EVENTS —
 * reused verbatim, not re-tuned, so both roles use the same thresholds).
 * Returns the winning address + its stats, or `null` when no group clears both thresholds.
 */
export function attributeBurnOrigin(groups) {
  return attributeDominantAddress(groups, 'from_addr');
}

/**
 * Projects the `transfer`-kind share of the WHOLE `events` table after the backfill this run's
 * attributions would justify — without actually touching any row. `attributionsByTokenId`: a Map
 * of `token_id -> { address, ... }` (this run's newly-computed attributions only — tokens that
 * already had a treasury, or that stayed unattributed, contribute no reclassification). A
 * transfer group reclassifies (counts toward the reduction) exactly when its `from_addr` OR
 * `to_addr` equals that SAME token's attributed address — matching the backfill SQL's own
 * per-direction WHERE clauses (from_addr -> issue, to_addr -> redeem) without needing to
 * duplicate that split here; either direction is a row this rule would move off `transfer`.
 */
export function projectTransferShareAfterBackfill(totals, transferGroups, attributionsByTokenId) {
  let reclassified = 0;
  for (const g of transferGroups) {
    const attr = attributionsByTokenId.get(g.token_id);
    if (!attr) continue;
    const addresses = attr.addresses ?? [attr.address];
    if (addresses.includes(g.from_addr) || addresses.includes(g.to_addr)) reclassified += g.cnt;
  }
  const transferAfter = totals.transfer_events - reclassified;
  const share = totals.total_events > 0 ? transferAfter / totals.total_events : 0;
  return { reclassified, transferAfter, share };
}

/**
 * Pure computation core of the attribute-emission pass (extracted so the
 * gate/burn-interaction logic is directly testable without spawning the CLI or touching
 * any file; `main()` below is a thin I/O wrapper around this). Given the assembled `data` (the
 * `--dump`/`--remote` shape) and the treasuries file's CURRENT contents, returns exactly what the
 * write step needs — no file is read or written here, nothing calls `process.exit`.
 *
 * The 5% transfer-share projection gate (`emissionGatePassed`) applies ONLY to the emission side,
 * not to the whole run: when it fails, `attributionsByTokenId` is cleared before this function
 * returns — never written, never counted toward "nothing to attribute" — while
 * `burnAttributionsByTokenId` is computed and returned exactly as
 * if the gate had passed, since burn-origin/redemption evidence is independent of whether the
 * mint-side backfill alone would clear the transfer-share threshold.
 *
 * The burn loop's own "is this address already known" check consults `attributionsByTokenId`
 * (this run's not-yet-written mint attributions) to avoid
 * re-appending an address that will become known moments later in the SAME run. That lookup is
 * gated on `emissionGatePassed` too — when the gate fails, this run's mint attributions will NEVER
 * be written, so treating one as "known" here would wrongly suppress a genuine redemption
 * attribution for the very address whose emission write is being skipped.
 */
export function computeAttributions(data, existingTreasuries) {
  const byToken = groupMintStatsByToken(data.mintStats);
  const attributionsByTokenId = new Map();
  let skippedExisting = 0;
  let belowThreshold = 0;

  for (const [tokenId, entry] of byToken) {
    const key = `${CHAIN_ID}:${entry.address}`;
    if (existingTreasuries[key]) {
      skippedExisting += 1;
      continue; // never overwrite a hand-verified entry (ADBE/AVGO/QCOM)
    }
    const attr = attributeEmission(entry.groups);
    if (!attr) {
      belowThreshold += 1;
      continue;
    }
    attributionsByTokenId.set(tokenId, { ...attr, tokenAddress: entry.address });
  }

  const projection = projectTransferShareAfterBackfill(data.totals, data.transferGroups, attributionsByTokenId);
  const emissionGatePassed = projection.share < MAX_TRANSFER_SHARE_AFTER_BACKFILL;

  // Burn-origin / redemption-address attribution (burn attribution) — symmetric to the
  // mint pass above, but ADDS to an existing entry (or creates a new 'unknown'-mechanism one)
  // rather than ever skipping a token outright for already having an entry: a token can perfectly
  // well already have an emission address on file (from this run's mint pass above, OR from a
  // prior run/hand-verification) and STILL be missing its redemption address.
  const byTokenBurn = groupBurnStatsByToken(data.burnStats);
  const burnAttributionsByTokenId = new Map(); // token_id -> { ...attr, tokenAddress, isNewEntry }
  let burnAlreadyKnown = 0;
  let burnBelowThreshold = 0;

  for (const [tokenId, entry] of byTokenBurn) {
    const attr = attributeBurnOrigin(entry.groups);
    if (!attr) {
      burnBelowThreshold += 1;
      continue;
    }
    const key = `${CHAIN_ID}:${entry.address}`;
    // What this token's treasury_addresses WILL be by the time the write loop below reaches the
    // burn pass — either its file-existing entry, or the entry the mint pass above just decided
    // to create this same run (not yet written to `existingTreasuries`, hence read from
    // `attributionsByTokenId`, not the file object). Gated on `emissionGatePassed` (see this
    // function's own doc comment).
    const mintAttr = emissionGatePassed ? attributionsByTokenId.get(tokenId) : undefined;
    // Checks BOTH roles — a re-run must not re-append an address that's already known,
    // whether it's currently filed as emission (treasury_addresses) or redemption
    // (redemption_addresses, e.g. from a prior run of this same burn pass).
    const knownAddresses = existingTreasuries[key]
      ? [
          ...existingTreasuries[key].treasury_addresses.map((a) => a.toLowerCase()),
          ...(existingTreasuries[key].redemption_addresses ?? []).map((a) => a.toLowerCase()),
        ]
      : mintAttr
        ? (mintAttr.addresses ?? [mintAttr.address])
        : [];
    if (knownAddresses.includes(attr.address)) {
      burnAlreadyKnown += 1; // already a known operational address for this token — nothing new
      continue;
    }
    burnAttributionsByTokenId.set(tokenId, {
      ...attr,
      tokenAddress: entry.address,
      isNewEntry: !existingTreasuries[key] && !mintAttr,
    });
  }

  // The emission-side gate applies HERE, not as a whole-script abort — clearing (rather than
  // branching separately in every downstream consumer) means the caller's
  // dry-run print, "nothing to attribute" check, and write loop all already treat a gate failure
  // as "no emission attributions this run" with no extra branching needed.
  if (!emissionGatePassed) {
    attributionsByTokenId.clear();
  }

  return {
    attributionsByTokenId,
    burnAttributionsByTokenId,
    projection,
    emissionGatePassed,
    counts: {
      mintGroups: byToken.size, skippedExisting, belowThreshold,
      burnGroups: byTokenBurn.size, burnAlreadyKnown, burnBelowThreshold,
    },
  };
}

function groupMintStatsByToken(mintStats) {
  const byToken = new Map(); // token_id -> { address, groups: [...] }
  for (const row of mintStats) {
    let entry = byToken.get(row.token_id);
    if (!entry) {
      entry = { address: row.address.toLowerCase(), groups: [] };
      byToken.set(row.token_id, entry);
    }
    entry.groups.push({ to_addr: row.to_addr.toLowerCase(), cnt: row.cnt, from_block: row.from_block, to_block: row.to_block });
  }
  return byToken;
}

/** Mirrors groupMintStatsByToken, keyed by from_addr (burn origin) instead of to_addr. */
function groupBurnStatsByToken(burnStats) {
  const byToken = new Map(); // token_id -> { address, groups: [...] }
  for (const row of burnStats) {
    let entry = byToken.get(row.token_id);
    if (!entry) {
      entry = { address: row.address.toLowerCase(), groups: [] };
      byToken.set(row.token_id, entry);
    }
    entry.groups.push({ from_addr: row.from_addr.toLowerCase(), cnt: row.cnt, from_block: row.from_block, to_block: row.to_block });
  }
  return byToken;
}

function evidenceText(attr) {
  const pct = (attr.share * 100).toFixed(1);
  if (attr.viaKnownSet) {
    const parts = attr.parts.map((p) => `${p.count} to ${p.address} (blocks ${p.fromBlock}-${p.toBlock})`).join(', ');
    return (
      `Observed on-chain emission addresses (no single address received >=${(MIN_MINT_SHARE * 100).toFixed(0)}% of mints, so ` +
      `Robinhood's two known emission addresses were counted as one set: EIP-1167 clones of one implementation, minted to by ` +
      `the same operator, the second replacing the first — a share-of-mints pattern, not an issuer/docs-confirmed designation). ` +
      `${attr.count} of ${attr.totalCount} mint events (${pct}%): ${parts}.`
    );
  }
  return (
    `Observed on-chain emission address (declarative rule: the address receiving >=${(MIN_MINT_SHARE * 100).toFixed(0)}% ` +
    `of a token's mint-destination volume, across >=${MIN_MINT_EVENTS} mint events, becomes the token's observed ` +
    `emission address — a share-of-mints pattern, not an issuer/docs-confirmed designation). ` +
    `${attr.count} of ${attr.totalCount} mint events (${pct}%) across blocks ${attr.fromBlock}-${attr.toBlock} went to ${attr.address}.`
  );
}

/**
 * Evidence sentence for a burn-origin attribution (burn attribution) — appended to an
 * existing emission entry's evidence, or used alone as a new entry's evidence when the token had
 * no prior emission entry. Deliberately mirrors evidenceText's structure/tone; the trailing
 * clause matches the literal template ("observed on-chain (burn
 * origin), blocks X-Y, N events, share P%") with real values substituted.
 */
function burnEvidenceText(attr) {
  const pct = (attr.share * 100).toFixed(1);
  return (
    `Observed on-chain (burn origin) redemption address (declarative rule: the address originating >=${(MIN_MINT_SHARE * 100).toFixed(0)}% ` +
    `of a token's burn-origin volume, across >=${MIN_MINT_EVENTS} burn events, becomes the token's observed ` +
    `redemption address — a share-of-burns pattern, not an issuer/docs-confirmed designation): ` +
    `observed on-chain (burn origin), blocks ${attr.fromBlock}-${attr.toBlock}, ${attr.count} events, share ${pct}%.`
  );
}

async function runWranglerQuery(db, sql) {
  const { stdout } = await execFileAsync('npx', ['wrangler', 'd1', 'execute', db, '--remote', '--json', '--command', sql], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout);
  // `wrangler d1 execute --json` returns an array of {results, success, meta} — one per
  // statement. A single --command is always exactly one statement.
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return first?.results ?? [];
}

async function fetchFromRemote(db) {
  const mintStats = await runWranglerQuery(
    db,
    `SELECT e.token_id, t.address, e.to_addr, COUNT(*) as cnt, MIN(e.block) as from_block, MAX(e.block) as to_block
     FROM events e JOIN tokens t ON t.id = e.token_id
     WHERE e.kind = 'mint' GROUP BY e.token_id, e.to_addr`
  );
  const totalsRows = await runWranglerQuery(
    db,
    `SELECT (SELECT COUNT(*) FROM events) as total_events,
            (SELECT COUNT(*) FROM events WHERE kind = 'transfer') as transfer_events`
  );
  const transferGroups = await runWranglerQuery(
    db,
    `SELECT token_id, from_addr, to_addr, COUNT(*) as cnt
     FROM events WHERE kind = 'transfer' GROUP BY token_id, from_addr, to_addr`
  );
  const burnStats = await runWranglerQuery(
    db,
    `SELECT e.token_id, t.address, e.from_addr, COUNT(*) as cnt, MIN(e.block) as from_block, MAX(e.block) as to_block
     FROM events e JOIN tokens t ON t.id = e.token_id
     WHERE e.kind = 'burn' GROUP BY e.token_id, e.from_addr`
  );
  return { mintStats, totals: totalsRows[0] ?? { total_events: 0, transfer_events: 0 }, transferGroups, burnStats };
}

async function fetchFromDump(dumpPath) {
  const raw = await readFile(dumpPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed.mintStats || !parsed.totals || !parsed.transferGroups) {
    throw new Error(`--dump file must have {mintStats, totals, transferGroups} — got keys: ${Object.keys(parsed).join(', ')}`);
  }
  // burnStats is optional for backward compatibility with dumps saved before burn attribution
  // existed — absent means "no burn-origin data available", so that attribution simply finds
  // nothing to do (never an error).
  if (!parsed.burnStats) parsed.burnStats = [];
  return parsed;
}

function parseArgs(argv) {
  const args = { mode: null, dumpPath: null, db: 'pegproof', dryRun: false, saveDumpPath: null, treasuriesPath: null, registryDataPath: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--remote') args.mode = 'remote';
    else if (a === '--dump') {
      args.mode = 'dump';
      args.dumpPath = argv[++i];
    } else if (a === '--db') args.db = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--save-dump') args.saveDumpPath = argv[++i];
    else if (a === '--treasuries') args.treasuriesPath = argv[++i];
    else if (a === '--registry-data') args.registryDataPath = argv[++i];
    else {
      process.stderr.write(`[attribute-emission] unrecognized argument: ${a}\n`);
      process.exit(1);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mode) {
    process.stderr.write(
      '[attribute-emission] usage: node attribute-emission.mjs (--dump <path> | --remote [--db <name>]) ' +
        '[--dry-run] [--save-dump <path>] [--treasuries <path>] [--registry-data <path>]\n'
    );
    process.exit(1);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const treasuriesPath = args.treasuriesPath ?? path.resolve(here, '../../registry/sources/treasuries.json');
  const registryDataPath = args.registryDataPath ?? path.resolve(here, '../../registry/data/robinhood-chain.json');

  const data = args.mode === 'remote' ? await fetchFromRemote(args.db) : await fetchFromDump(args.dumpPath);

  if (args.saveDumpPath) {
    await writeFile(args.saveDumpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    process.stdout.write(`[attribute-emission] saved dump to ${args.saveDumpPath}\n`);
  }

  const existingTreasuries = JSON.parse(await readFile(treasuriesPath, 'utf8'));
  const registryData = JSON.parse(await readFile(registryDataPath, 'utf8'));

  const { attributionsByTokenId, burnAttributionsByTokenId, projection, emissionGatePassed, counts } =
    computeAttributions(data, existingTreasuries);

  process.stdout.write(
    `[attribute-emission] mint-destination groups for ${counts.mintGroups} token(s); ` +
      `${attributionsByTokenId.size} newly attributed, ${counts.skippedExisting} already had a treasury entry (untouched), ` +
      `${counts.belowThreshold} stayed below threshold (left 'unknown')\n`
  );
  process.stdout.write(
    `[attribute-emission] projected transfer share after backfill: ${(projection.share * 100).toFixed(2)}% ` +
      `(${projection.transferAfter} of ${data.totals.total_events} events; ${projection.reclassified} rows would reclassify)\n`
  );

  // This used to `process.exit(1)` here, aborting the ENTIRE run —
  // including the burn-origin/redemption pass, which is an INDEPENDENT signal (from_addr
  // concentration on burn events) that has nothing to do with whether the mint-side backfill
  // sufficiently reduces the transfer share. A token whose OWN burns clear the redemption
  // threshold was therefore never attributed just because the run's overall mint-side numbers
  // hadn't cleared 5% yet. The gate (computed inside computeAttributions, see its own doc comment
  // for the full mechanics) now applies ONLY to the emission-side write below —
  // `attributionsByTokenId` already comes back empty when the gate failed, never written and
  // never counted toward "nothing to attribute" — while `burnAttributionsByTokenId` is computed
  // and returned exactly as if the gate had passed.
  if (!emissionGatePassed) {
    process.stderr.write(
      `[attribute-emission] WARNING: projected transfer share ${(projection.share * 100).toFixed(2)}% is still >= ` +
        `${(MAX_TRANSFER_SHARE_AFTER_BACKFILL * 100).toFixed(0)}% after the backfill this run would recommend — ` +
        'the emission/mint-side rule as computed would not fix the transfer-classification problem it exists for. ' +
        'Skipping the EMISSION-side write this run (no treasury_addresses/emission_mechanism changes from the mint ' +
        'pass); the burn-origin/redemption pass below is independent and still proceeds.\n'
    );
  }

  process.stdout.write(
    `[attribute-emission] burn-origin groups for ${counts.burnGroups} token(s); ` +
      `${burnAttributionsByTokenId.size} newly attributed as a redemption address, ` +
      `${counts.burnAlreadyKnown} already known (untouched), ${counts.burnBelowThreshold} stayed below threshold\n`
  );

  if (attributionsByTokenId.size === 0 && burnAttributionsByTokenId.size === 0) {
    process.stdout.write('[attribute-emission] nothing to attribute — no files written.\n');
    return;
  }

  if (args.dryRun) {
    process.stdout.write('[attribute-emission] --dry-run: not writing files. Would attribute:\n');
    for (const [, attr] of attributionsByTokenId) {
      process.stdout.write(`  emission: ${attr.tokenAddress} -> ${attr.addresses.join(' + ')} (${attr.count}/${attr.totalCount}, ${(attr.share * 100).toFixed(1)}%)${attr.viaKnownSet ? ' [known Robinhood pair]' : ''}\n`);
    }
    for (const [, attr] of burnAttributionsByTokenId) {
      process.stdout.write(
        `  redemption: ${attr.tokenAddress} <- ${attr.address} (${attr.count}/${attr.totalCount}, ${(attr.share * 100).toFixed(1)}%)` +
          `${attr.isNewEntry ? ' [new entry, emission_mechanism=unknown]' : ' [appended to existing entry]'}\n`
      );
    }
    return;
  }

  for (const [, attr] of attributionsByTokenId) {
    const key = `${CHAIN_ID}:${attr.tokenAddress}`;
    existingTreasuries[key] = {
      treasury_addresses: [...attr.addresses],
      redemption_addresses: [],
      emission_mechanism: 'treasury',
      evidence: evidenceText(attr),
    };

    const record = registryData.find((r) => r.chain_id === CHAIN_ID && r.address.toLowerCase() === attr.tokenAddress);
    if (record) {
      // Only these fields — everything else (verification, sources, first_seen, name, ...)
      // is derived from the token's OWN candidate provenance by buildRecords (registry/src/build.ts)
      // and is untouched here on purpose (see this script's module doc comment: treasury
      // attribution only ever changes emission_mechanism/treasury_addresses in buildRecords()).
      record.emission_mechanism = 'treasury';
      record.treasury_addresses = [...attr.addresses];
      record.redemption_addresses = record.redemption_addresses ?? [];
    } else {
      process.stderr.write(`[attribute-emission] WARNING: no robinhood-chain.json record found for ${attr.tokenAddress} — treasuries.json updated, registry data NOT patched for this address\n`);
    }
  }

  for (const [, attr] of burnAttributionsByTokenId) {
    const key = `${CHAIN_ID}:${attr.tokenAddress}`;
    const existing = existingTreasuries[key];
    if (existing) {
      // The redemption address is now ADDED to redemption_addresses, a field disjoint
      // from treasury_addresses (which stays emission-only) — existing emission_mechanism,
      // treasury_addresses, and original evidence are left exactly as they were; only
      // redemption_addresses gains the new entry, and its own evidence sentence is APPENDED
      // (never replaces what's there).
      existing.redemption_addresses = [...(existing.redemption_addresses ?? []), attr.address];
      existing.evidence = `${existing.evidence} ${burnEvidenceText(attr)}`;
    } else {
      // No emission evidence for this token at all — 'unknown', never 'treasury': burn
      // concentration is redemption evidence, not an emission-mechanism claim. treasury_addresses
      // stays empty (emission-only field); the redemption address is the token's only known
      // operational address so far.
      existingTreasuries[key] = {
        treasury_addresses: [],
        redemption_addresses: [attr.address],
        emission_mechanism: 'unknown',
        evidence: burnEvidenceText(attr),
      };
    }

    const record = registryData.find((r) => r.chain_id === CHAIN_ID && r.address.toLowerCase() === attr.tokenAddress);
    if (record) {
      record.treasury_addresses = existingTreasuries[key].treasury_addresses;
      record.redemption_addresses = existingTreasuries[key].redemption_addresses;
      record.emission_mechanism = existingTreasuries[key].emission_mechanism;
    } else {
      process.stderr.write(`[attribute-emission] WARNING: no robinhood-chain.json record found for ${attr.tokenAddress} — treasuries.json updated, registry data NOT patched for this address\n`);
    }
  }

  await writeFile(treasuriesPath, JSON.stringify(existingTreasuries, null, 2) + '\n', 'utf8');
  await writeFile(registryDataPath, JSON.stringify(registryData, null, 2) + '\n', 'utf8');
  process.stdout.write(
    `[attribute-emission] wrote ${attributionsByTokenId.size} new emission entr${attributionsByTokenId.size === 1 ? 'y' : 'ies'} and ` +
      `${burnAttributionsByTokenId.size} redemption-address addition${burnAttributionsByTokenId.size === 1 ? '' : 's'} to ${treasuriesPath} ` +
      `and patched ${registryDataPath}. Next: run \`npm run gen\` in collector/ to regenerate registry.gen.ts.\n`
  );
}

// Only run main() when executed directly (`node attribute-emission.mjs ...`) — not when imported
// for its pure functions (attributeEmission, projectTransferShareAfterBackfill) by tests.
if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => {
    process.stderr.write(`[attribute-emission] ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
