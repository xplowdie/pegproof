import { isSafeImpostorTicker } from './impostor-ticker.js';
import type { Address, Candidate, Classification, ImpostorRecord, OnchainFacts, RegistryRecord, Verification } from './types.js';

// Names of other tokenized-stock issuers. A contract whose name carries one may be that issuer's
// own product rather than a copy, so the rule never calls it a look-alike; a person decides.
export const OTHER_ISSUERS = ['backpack', 'xstock', 'dinari', 'ondo', 'reality', 'kraken'];

/** The registry name without the issuer suffix: 'NVIDIA • Robinhood Token' -> 'NVIDIA'. */
export function companyOf(officialName: string): string {
  return officialName.replace(/\s*•\s*Robinhood Token\s*$/u, '').trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 'impostor' only when the contract claims to be the registry token: its symbol() is exactly the
 *  registry ticker, its name() is the ticker or contains the company name or "Robinhood", and it
 *  names no other tokenized-stock issuer. Anything else stays 'unknown' until a person reviews it;
 *  automatic 'unrelated' is forbidden. */
export function classifyCollider(factName: string, factSymbol: string, officialName: string, ticker: string): 'impostor' | 'unknown' {
  const n = factName.trim().toLowerCase();
  const t = ticker.trim().toLowerCase();
  if (factSymbol.trim().toLowerCase() !== t) return 'unknown';
  if (OTHER_ISSUERS.some(w => n.includes(w))) return 'unknown';
  const company = companyOf(officialName).toLowerCase();
  const namesCompany = company.length >= 3 && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(company)}(?![\\p{L}\\p{N}])`, 'u').test(n);
  return n === t || n.includes('robinhood') || namesCompany ? 'impostor' : 'unknown';
}

/** Manual override for a specific address, bypassing classifyCollider entirely.
 *  Used for candidates whose identity is too ambiguous for the
 *  mimicry heuristic to be trusted — never inferred automatically. */
export type ForcedClassification = { classification: Exclude<Classification, 'official'>; evidence: string };

export interface BuildInput {
  candidates: Candidate[];
  facts: Map<string, OnchainFacts>;                 // key: address.toLowerCase()
  // treasury_addresses is EMISSION-only now; redemption_addresses (new,
  // optional for backward compat with any not-yet-migrated source entry) holds the disjoint
  // burn-origin/redemption set. See registry/sources/treasuries.json's own entries.
  treasuries: Record<string, { treasury_addresses: string[]; redemption_addresses?: string[]; emission_mechanism: string; evidence: string }>;
  today: string;                                    // YYYY-MM-DD
  /** address.toLowerCase() -> forced classification, applied before classifyCollider. */
  forcedClassifications?: Record<string, ForcedClassification>;
  /** address.toLowerCase() -> the live verify attempt's error, already escaped for a terminal, surfaced as a pending reason. */
  verifyErrors?: Record<string, string>;
  /**
   * The registry's own PRIOR output (e.g. the existing
   * registry/data/robinhood-chain.json before this run), consulted so a full rebuild does not
   * treat every already-registered official token as "first seen today" again. Before this field
   * existed, `buildRecords` unconditionally stamped `first_seen: today` and a fresh
   * single-entry `sources: [{url, as_of: today}]` for EVERY official candidate, on EVERY run —
   * a full rebuild (one that re-verifies every candidate, not just newly-onboarded ones) silently
   * overwrote real history for tokens that had already been registered for months.
   * Optional — omitting it (e.g. a from-scratch bootstrap with no prior file, or a caller that
   * intentionally wants fresh timestamps) preserves the original "always stamp today" behavior.
   */
  existingRecords?: readonly RegistryRecord[];
}

/** Finds an existing record for (chainId, address) — case-insensitive on the address, matching
 * this codebase's own `alreadyOnboarded` convention (registry/scripts/onboard-tokens.ts). Pure,
 * exported for direct testing. */
export function findExistingRecord(
  existingRecords: readonly RegistryRecord[] | undefined,
  chainId: number,
  address: string
): RegistryRecord | undefined {
  if (!existingRecords) return undefined;
  const addrLower = address.toLowerCase();
  return existingRecords.find(r => r.chain_id === chainId && r.address.toLowerCase() === addrLower);
}

/** Appends a fresh `{url, as_of}` entry to an existing record's source history, UNLESS the most
 * recent existing entry already has the identical (url, as_of) pair (a same-day rerun against the
 * same source must not grow the array with a duplicate every time). Preserves every distinct
 * historical entry — a refresh merges into the existing file's sources instead of
 * replacing the history with one fresh entry. */
export function mergeSources(existingSources: readonly { url: string; as_of: string }[], fresh: { url: string; as_of: string }): { url: string; as_of: string }[] {
  const last = existingSources[existingSources.length - 1];
  if (last && last.url === fresh.url && last.as_of === fresh.as_of) return existingSources.slice();
  return [...existingSources, fresh];
}
export interface BuildOutput {
  records: RegistryRecord[];
  impostors: ImpostorRecord[];
  pending: { address: string; reason: string }[];
}

/** An undefined seed ticker resolves from the on-chain symbol; a *defined*
 *  seed ticker that disagrees with the on-chain symbol is overridden by the symbol too — but the
 *  override is always logged to pending.json, never applied silently. */
function resolveTicker(
  seedTicker: string | undefined, onchainSymbol: string, address: Address, pending: BuildOutput['pending'],
): string {
  if (!seedTicker) return onchainSymbol;
  if (seedTicker.toUpperCase() !== onchainSymbol.toUpperCase()) {
    pending.push({ address, reason: `seed ticker ${seedTicker} != on-chain symbol ${onchainSymbol} — resolved to symbol` });
    return onchainSymbol;
  }
  return seedTicker;
}

/** Disclosed-redaction policy: a candidate's live-verified
 *  on-chain name() is never hosted verbatim in the public data files when it is offensive.
 *  The address stays so anyone can verify the ground truth themselves — this is disclosure,
 *  not silent alteration: never-fabricate is honored because we say plainly that we redacted,
 *  and the raw value is one on-chain read away for anyone who wants it. Any candidate may carry
 *  `redactName` (registry/sources/*.json: `redact_name: true`); verbatim is restorable only by
 *  a human flipping that flag back off.
 */
function redactedName(address: Address): string {
  return `[redacted — offensive on-chain name; verify via name() at ${address}]`;
}
function redactedEvidence(address: Address, officialName: string | undefined, officialAddress: Address | undefined): string {
  const officialPart = officialName && officialAddress
    ? `differs from official "${officialName}" (${officialAddress})`
    : 'differs from official (no official reference resolved)';
  return `on-chain name() redacted (offensive); ${officialPart}; verifiable on-chain at ${address}`;
}

export function buildRecords(input: BuildInput): BuildOutput {
  const records: RegistryRecord[] = [];
  const impostors: ImpostorRecord[] = [];
  const pending: BuildOutput['pending'] = [];

  const officials = input.candidates.filter(c => c.hintOfficial && c.ticker);
  const officialByTicker = new Map(officials.map(o => [o.ticker!.toUpperCase(), o]));

  for (const c of input.candidates) {
    const addrLower = c.address.toLowerCase();
    const f = input.facts.get(addrLower);
    if (!f) {
      const err = input.verifyErrors?.[addrLower];
      pending.push({ address: c.address, reason: err ? `verification failed: ${err}` : 'verification failed or not attempted' });
      continue;
    }

    if (c.hintOfficial) {
      const ticker = resolveTicker(c.ticker, f.symbol, c.address, pending);
      const t = input.treasuries[`${c.chainId}:${addrLower}`];
      // 'verified' only for docs-sourced candidates; nothing is docs-confirmed
      // yet (the docs.robinhood.com fetch failed), so every current 'catalog' entry is rpc-only.
      const verification: Verification = c.sourceClass === 'docs' ? 'verified' : 'rpc-only';
      const name = c.redactName ? redactedName(c.address) : f.name;
      // A token already present in `existingRecords` keeps its ORIGINAL
      // first_seen and its full sources history (a fresh entry is appended, not substituted) — a
      // full rebuild must not treat an already-registered token as newly discovered today.
      const existing = findExistingRecord(input.existingRecords, c.chainId, c.address);
      records.push({
        // Neutral: no docs data was ever obtained for the underlying, so this must not claim
        // "per issuer docs" — the ticker itself is the only underlying-asset fact we actually have.
        ticker, name, underlying: `${ticker}`,
        issuer: c.chainId === 4663 ? 'robinhood' : 'robinhood-eu-classic',
        chain_id: c.chainId, address: c.address, decimals: f.decimals, standard: 'erc20',
        dividend_mechanism: c.chainId === 4663 ? { type: 'erc8056-ui-multiplier' } : null,
        emission_mechanism: (t?.emission_mechanism as RegistryRecord['emission_mechanism']) ?? 'unknown',
        treasury_addresses: (t?.treasury_addresses ?? []) as RegistryRecord['treasury_addresses'],
        redemption_addresses: (t?.redemption_addresses ?? []) as RegistryRecord['redemption_addresses'],
        oracle_feed: null,
        verification,
        status: 'active',
        first_seen: existing?.first_seen ?? input.today,
        sources: existing ? mergeSources(existing.sources, { url: c.sourceUrl, as_of: input.today }) : [{ url: c.sourceUrl, as_of: input.today }],
      });
      continue;
    }

    const ticker = (c.ticker ?? f.symbol).toUpperCase();
    const official = officialByTicker.get(ticker);
    const forced = input.forcedClassifications?.[addrLower];

    if (forced) {
      // A forced entry's ticker is the candidate's own on-chain symbol, not an official ticker, so it
      // can carry anything; one the schema would refuse waits for a person instead of failing the build.
      if (!isSafeImpostorTicker(ticker)) {
        pending.push({ address: c.address, reason: `ticker ${JSON.stringify(ticker)} has control, bidi or formula-leading characters; needs manual review` });
        continue;
      }
      const name = c.redactName ? redactedName(c.address) : f.name;
      const officialFacts = official ? input.facts.get(official.address.toLowerCase()) : undefined;
      const evidence = c.redactName
        ? redactedEvidence(c.address, officialFacts?.name, official?.address)
        : forced.evidence;
      impostors.push({
        ticker, name, chain_id: c.chainId, address: c.address,
        classification: forced.classification,
        ...(forced.classification === 'impostor' && official ? { mimics: official.address } : {}),
        evidence,
        sources: [{ url: c.sourceUrl, as_of: input.today }],
      });
      continue;
    }

    if (official) {
      const officialFacts = input.facts.get(official.address.toLowerCase());
      // classification always runs on the real on-chain name — redaction is a publish-time
      // display concern only, never an input to the mimicry heuristic itself.
      const classification = classifyCollider(f.name, f.symbol, officialFacts?.name ?? '', ticker);
      // The record carries the contract's own symbol, as the API documents; `ticker` only found the
      // registry token it collides with, which `mimics` links for a look-alike.
      const symbol = f.symbol.trim().toUpperCase();
      if (!isSafeImpostorTicker(symbol)) {
        pending.push({ address: c.address, reason: `symbol ${JSON.stringify(symbol)} has control, bidi or formula-leading characters; needs manual review` });
        continue;
      }
      const name = c.redactName ? redactedName(c.address) : f.name;
      const evidence = c.redactName
        ? redactedEvidence(c.address, officialFacts?.name, official.address)
        : `name="${f.name}" vs official="${officialFacts?.name ?? '?'}" (${official.address})`;
      impostors.push({
        ticker: symbol, name, chain_id: c.chainId, address: c.address,
        classification,
        ...(classification === 'impostor' ? { mimics: official.address } : {}),
        evidence,
        sources: [{ url: c.sourceUrl, as_of: input.today }],
      });
      continue;
    }

    pending.push({ address: c.address, reason: 'no official reference for ticker; needs manual review' });
  }
  return { records, impostors, pending };
}
