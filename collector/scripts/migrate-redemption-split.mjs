#!/usr/bin/env node
// One-off, documented migration: splits the registry's single, mixed
// `treasury_addresses` array into two disjoint roles (2026-09-07):
// `treasury_addresses` becomes EMISSION-only ("issued from"), and a NEW `redemption_addresses`
// field holds the burn-origin/redemption set ("redeemed through"). Motivation: the public
// vocabulary already distinguishes the two ("issued from" vs "redeemed through"), R0a requires
// treasury_balance to mean ONLY emission (the burner holds ~0 but doesn't semantically belong
// there), and R2's explanations must name which role an address plays.
//
// WHAT GOT MIXED, AND WHY THIS SCRIPT EXISTS: the burn-attribution pass (2026-09-07,
// collector/scripts/attribute-emission.mjs's attributeBurnOrigin)
// appended the observed redemption/burner address (0xa8553db0049fc6843c0d00d0efc08d31848e3c74 —
// confirmed the SOLE origin of every burn event in the ledger, on 52 tokens) directly into the
// same `treasury_addresses` array the emission address already lived in — correct at the time
// (that array's real semantics was just "known operational addresses"), but wrong under the
// vocabulary/R0a requirements above. This script is the one-off that un-mixes it: it does NOT
// re-run any attribution query or touch `events` — it is a pure, deterministic re-shape of
// already-decided data, run ONCE against the working tree (never invoked by production code or
// CI). attribute-emission.mjs itself is updated separately (in the same change) to write NEW
// burn-origin attributions directly into redemption_addresses going forward, so this migration
// only ever needs to run this one time for the 52 entries the burn-attribution pass already produced.
//
// IDEMPOTENT: safe to re-run — an entry where the burner address is already absent from
// treasury_addresses (already migrated, or never had it) is left with treasury_addresses
// untouched and redemption_addresses defaulted to [] if missing (never duplicated if already
// present). Verified against the live source before writing: exactly 52 of 180 treasuries.json
// entries contain the burner address, always alongside a DIFFERENT (emission) address — never
// alone — matching the "(burn origin)" evidence phrase on exactly those same 52 entries (checked
// 1:1, zero mismatches either direction).
//
// SCOPE: mutates registry/sources/treasuries.json (the evidentiary source) AND
// registry/data/robinhood-chain.json (the built registry attribute-emission.mjs already patches
// directly, with no live-RPC rebuild of the registry — same reasoning:
// don't force a network-dependent full rebuild for a pure data reshape). Every OTHER field on
// every record (name, verification, sources, first_seen, ...) is left untouched. Does NOT touch
// dist/rwa-registry (the separate public-export copy, schema'd independently) — that field lands
// there at its own next refresh, a separate decision.
//
// Usage: node migrate-redemption-split.mjs [--treasuries <path>] [--registry-data <path>] [--dry-run]

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const CHAIN_ID = 4663;
// The single, confirmed dedicated burner/redemption address (R2 triage, 2026-09-07 — origin of
// ALL 1,718 burn-kind events in the ledger; receives no mints). Hardcoded deliberately: this
// migration is a one-off for THIS specific, already-verified address, not a generic rule (the
// generic rule lives in attribute-emission.mjs's attributeBurnOrigin, for future runs).
const BURNER = '0xa8553db0049fc6843c0d00d0efc08d31848e3c74';

function parseArgs(argv) {
  const args = { treasuriesPath: null, registryDataPath: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--treasuries') args.treasuriesPath = argv[++i];
    else if (a === '--registry-data') args.registryDataPath = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else {
      process.stderr.write(`[migrate-redemption-split] unrecognized argument: ${a}\n`);
      process.exit(1);
    }
  }
  return args;
}

/** Pure transform, exported for testing: given one entry's current shape, returns the migrated
 * shape (treasury_addresses with BURNER removed if present, redemption_addresses gaining it) plus
 * whether anything actually changed. Never mutates its input. */
export function migrateEntry(entry) {
  const treasuryAddresses = (entry.treasury_addresses ?? []).map((a) => a.toLowerCase());
  const hadBurnerInTreasury = treasuryAddresses.includes(BURNER);
  const existingRedemption = (entry.redemption_addresses ?? []).map((a) => a.toLowerCase());

  const newTreasuryAddresses = treasuryAddresses.filter((a) => a !== BURNER);
  const newRedemptionAddresses = hadBurnerInTreasury && !existingRedemption.includes(BURNER)
    ? [...existingRedemption, BURNER]
    : existingRedemption;

  const changed =
    hadBurnerInTreasury ||
    entry.redemption_addresses === undefined; // normalize shape even for untouched entries

  return {
    entry: { ...entry, treasury_addresses: newTreasuryAddresses, redemption_addresses: newRedemptionAddresses },
    changed,
    movedBurner: hadBurnerInTreasury,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const treasuriesPath = args.treasuriesPath ?? path.resolve(here, '../../registry/sources/treasuries.json');
  const registryDataPath = args.registryDataPath ?? path.resolve(here, '../../registry/data/robinhood-chain.json');

  const treasuries = JSON.parse(await readFile(treasuriesPath, 'utf8'));
  const registryData = JSON.parse(await readFile(registryDataPath, 'utf8'));

  let movedCount = 0;
  let normalizedOnlyCount = 0;
  for (const [key, entry] of Object.entries(treasuries)) {
    const { entry: migrated, changed, movedBurner } = migrateEntry(entry);
    treasuries[key] = migrated;
    if (movedBurner) movedCount += 1;
    else if (changed) normalizedOnlyCount += 1;

    if (movedBurner) {
      const address = key.split(':')[1];
      const record = registryData.find((r) => r.chain_id === CHAIN_ID && r.address.toLowerCase() === address);
      if (record) {
        record.treasury_addresses = migrated.treasury_addresses;
        record.redemption_addresses = migrated.redemption_addresses;
      } else {
        process.stderr.write(`[migrate-redemption-split] WARNING: no robinhood-chain.json record for ${address} — treasuries.json migrated, registry data NOT patched\n`);
      }
    }
  }

  // Normalize shape on every OTHER robinhood-chain.json record too (chain_id 4663), so every
  // record — not just the 52 touched above — carries an explicit redemption_addresses (default
  // []), matching RegistryRecord's type (always-present field, may be empty).
  let registryNormalizedCount = 0;
  for (const record of registryData) {
    if (record.chain_id === CHAIN_ID && record.redemption_addresses === undefined) {
      record.redemption_addresses = [];
      registryNormalizedCount += 1;
    }
  }

  process.stdout.write(
    `[migrate-redemption-split] treasuries.json: ${movedCount} entr${movedCount === 1 ? 'y' : 'ies'} had the burner ` +
      `address moved from treasury_addresses to redemption_addresses; ${normalizedOnlyCount} entr${normalizedOnlyCount === 1 ? 'y' : 'ies'} ` +
      `only gained an explicit empty redemption_addresses; robinhood-chain.json: ${registryNormalizedCount} record(s) normalized.\n`
  );

  if (args.dryRun) {
    process.stdout.write('[migrate-redemption-split] --dry-run: not writing files.\n');
    return;
  }

  await writeFile(treasuriesPath, JSON.stringify(treasuries, null, 2) + '\n', 'utf8');
  await writeFile(registryDataPath, JSON.stringify(registryData, null, 2) + '\n', 'utf8');
  process.stdout.write(`[migrate-redemption-split] wrote ${treasuriesPath} and ${registryDataPath}. Next: run \`npm run gen\` in collector/.\n`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => {
    process.stderr.write(`[migrate-redemption-split] ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
