/** Pure transforms for gen-registry.ts, tested in test/gen-registry.test.ts. */
import { csvCell } from '../../registry/src/csv.js';
import { isSafeImpostorTicker } from '../../registry/src/impostor-ticker.js';
import { validateOtherIssuerSources, type OtherIssuerSource } from '../../registry/src/other-issuers.js';

export interface SourceRef {
  url: string;
  as_of: string;
}

export interface ChainRecord {
  ticker: string;
  name: string;
  underlying: string;
  issuer: string;
  chain_id: number;
  address: string;
  decimals: number;
  standard: string;
  dividend_mechanism: unknown;
  emission_mechanism: string;
  treasury_addresses: string[];
  oracle_feed: unknown;
  verification: string;
  status: string;
  first_seen: string;
  sources: SourceRef[];
  redemption_addresses: string[];
}

export interface ImpostorRecord {
  ticker: string;
  name: string;
  chain_id: number;
  address: string;
  classification: 'impostor' | 'unrelated' | 'unknown';
  mimics?: string;
  evidence: string;
  sources: SourceRef[];
}

export interface RegistryEntry {
  ticker: string;
  name: string;
  address: string;
  decimals: number;
}

export interface ImpostorEntry {
  ticker: string;
  name: string;
  address: string;
  classification: 'impostor' | 'unrelated' | 'unknown';
  mimics: string | null;
  evidence: string;
}

export interface OtherIssuerToken {
  issuer: string;
  issuer_name: string;
  ticker: string;
  name: string;
  underlying: string;
  address: string;
  source: string;
  as_of: string;
}

export interface OtherIssuerLookAlike {
  issuer: string;
  issuer_name: string;
  ticker: string;
  name: string;
  address: string;
  imitates: string;
}

/** One token in the public registry.json: only the publishable fields, so nothing else can leak. */
export interface PublicToken {
  ticker: string;
  name: string;
  address: string;
  decimals: number;
  issuer: string;
  status: string;
  first_seen: string;
  verification: string;
  sources: SourceRef[];
  name_redacted?: true;
}

export interface RegistryJson {
  as_of: string;
  count: number;
  license: string;
  tokens: PublicToken[];
}

export const LICENSE_TEXT = 'CC-BY-4.0 — pegproof rwa-registry — https://creativecommons.org/licenses/by/4.0/';

// registry/src/build.ts's redactedName() marker. Redaction happens there; this only discloses it
// (`name_redacted: true`).
export const REDACTION_MARKER = /^\[redacted — offensive on-chain name; verify via name\(\) at 0x[0-9a-fA-F]+\]$/;

/** Orders by lowercase address, so the output does not depend on source-file order. */
export function sortChainByAddress(chain: readonly ChainRecord[]): ChainRecord[] {
  return [...chain].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
}

export function buildRegistry(sortedChain: readonly ChainRecord[]): RegistryEntry[] {
  return sortedChain.map((r) => ({
    ticker: r.ticker,
    name: r.name,
    address: r.address,
    decimals: r.decimals,
  }));
}

export function buildImpostors(raw: readonly ImpostorRecord[]): ImpostorEntry[] {
  for (const r of raw) {
    if (!isSafeImpostorTicker(r.ticker)) {
      throw new Error(`buildImpostors: impostor ${r.address} has a ticker with control, bidi or formula-leading characters (${JSON.stringify(r.ticker)}); see registry/schema/impostors.schema.json`);
    }
  }
  return raw.map((r) => ({
    ticker: r.ticker,
    name: r.name,
    address: r.address,
    classification: r.classification,
    mimics: r.mimics ?? null,
    evidence: r.evidence,
  }));
}

/** Flattens other issuers' lists, ordered by issuer then address. Throws when a file fails
 * validateOtherIssuerSources, an address appears twice, is already a registry token or a catalogued
 * address (the registry and the catalogue always win), or when a copy imitates an address its
 * issuer does not list. */
export function buildOtherIssuers(
  sources: readonly OtherIssuerSource[],
  registry: readonly RegistryEntry[],
  impostors: readonly ImpostorEntry[]
): { tokens: OtherIssuerToken[]; lookAlikes: OtherIssuerLookAlike[] } {
  validateOtherIssuerSources(sources);
  const taken = new Set([...registry, ...impostors].map((e) => e.address.toLowerCase()));
  const tokens: OtherIssuerToken[] = [];
  const lookAlikes: OtherIssuerLookAlike[] = [];
  for (const s of [...sources].sort((a, b) => a.issuer.localeCompare(b.issuer))) {
    const listed = new Set<string>();
    const all = [...s.tokens.map((t) => ({ ...t, kind: 'token' })), ...s.look_alikes.map((l) => ({ ...l, kind: 'look-alike' }))];
    for (const e of all) {
      if (taken.has(e.address)) throw new Error(`buildOtherIssuers: ${s.issuer} ${e.ticker} ${e.address} is already in the registry, the catalogue or another list`);
      taken.add(e.address);
      if (e.kind === 'token') listed.add(e.address);
    }
    for (const t of [...s.tokens].sort((a, b) => a.address.localeCompare(b.address))) {
      tokens.push({ issuer: s.issuer, issuer_name: s.issuer_name, ticker: t.ticker, name: t.name, underlying: t.underlying, address: t.address, source: s.source.url, as_of: s.source.as_of });
    }
    for (const l of [...s.look_alikes].sort((a, b) => a.address.localeCompare(b.address))) {
      if (!listed.has(l.imitates)) throw new Error(`buildOtherIssuers: ${s.issuer} look-alike ${l.address} imitates ${l.imitates}, which ${s.issuer} does not list`);
      lookAlikes.push({ issuer: s.issuer, issuer_name: s.issuer_name, ticker: l.ticker, name: l.name, address: l.address, imitates: l.imitates });
    }
  }
  return { tokens, lookAlikes };
}

/** The newest sources[].as_of, not wall-clock, so regenerating unchanged data is a no-op diff. */
export function computeAsOf(chain: readonly ChainRecord[]): string {
  let max: string | null = null;
  for (const r of chain) {
    for (const s of r.sources) {
      if (max === null || s.as_of > max) max = s.as_of;
    }
  }
  if (max === null) {
    throw new Error('computeAsOf: no sources[].as_of found across any record — refusing to fabricate one');
  }
  return max;
}

export function buildPublicTokens(sortedChain: readonly ChainRecord[]): PublicToken[] {
  return sortedChain.map((r) => {
    const token: PublicToken = {
      ticker: r.ticker,
      name: r.name,
      address: r.address,
      decimals: r.decimals,
      issuer: r.issuer,
      status: r.status,
      first_seen: r.first_seen,
      verification: r.verification,
      sources: r.sources,
    };
    if (REDACTION_MARKER.test(r.name)) token.name_redacted = true;
    return token;
  });
}

export function buildRegistryJson(sortedChain: readonly ChainRecord[], asOf: string): RegistryJson {
  const tokens = buildPublicTokens(sortedChain);
  return { as_of: asOf, count: tokens.length, license: LICENSE_TEXT, tokens };
}

// Same 9 columns as the JSON payload's per-token fields, same order.
export const CSV_COLUMNS = [
  'ticker', 'name', 'address', 'decimals', 'issuer', 'status', 'first_seen', 'verification', 'sources',
] as const;

// `sources` is an array of objects: JSON-encoded into its cell, then CSV-escaped. csvCell
// neutralises formula-leading cells (on-chain name/ticker are chosen by the token's deployer).
function escCsv(v: unknown): string {
  return csvCell(typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? ''));
}

export function buildCsv(tokens: readonly PublicToken[]): string {
  const lines = [
    CSV_COLUMNS.join(','),
    ...tokens.map((t) => CSV_COLUMNS.map((c) => escCsv(t[c])).join(',')),
  ];
  return lines.join('\n') + '\n';
}

/** `asOf` is registry.json's `as_of` (computeAsOf), so the worker can name the registry build it answers from. */
export function renderRegistryGenTs(
  registry: readonly RegistryEntry[],
  impostors: readonly ImpostorEntry[],
  asOf: string,
  otherIssuers: { tokens: readonly OtherIssuerToken[]; lookAlikes: readonly OtherIssuerLookAlike[] } = { tokens: [], lookAlikes: [] }
): string {
  return `// GENERATED by api/scripts/gen-registry.ts from registry/data/robinhood-chain.json,
// registry/data/known_impostors.json and registry/sources/other-issuers/*.json — DO NOT EDIT BY HAND.
// Re-run \`npm run gen\` (api/package.json) after any source file changes.

/** registry.json's \`as_of\`: the newest source date cited by the registry. */
export const REGISTRY_AS_OF = ${JSON.stringify(asOf)};

export interface RegistryEntry {
  ticker: string;
  name: string;
  address: string;
  decimals: number;
}

export const REGISTRY: readonly RegistryEntry[] = ${JSON.stringify(registry, null, 2)};

export interface ImpostorEntry {
  ticker: string;
  name: string;
  address: string;
  classification: 'impostor' | 'unrelated' | 'unknown';
  mimics: string | null;
  evidence: string;
}

export const IMPOSTORS: readonly ImpostorEntry[] = ${JSON.stringify(impostors, null, 2)};

/** Another issuer's token, as that issuer's own published list gives it (not in the registry). */
export interface OtherIssuerToken {
  issuer: string;
  issuer_name: string;
  ticker: string;
  name: string;
  underlying: string;
  address: string;
  source: string;
  as_of: string;
}

export const OTHER_ISSUER_TOKENS: readonly OtherIssuerToken[] = ${JSON.stringify(otherIssuers.tokens, null, 2)};

/** A copy of another issuer's token: \`imitates\` is the address that issuer lists. */
export interface OtherIssuerLookAlike {
  issuer: string;
  issuer_name: string;
  ticker: string;
  name: string;
  address: string;
  imitates: string;
}

export const OTHER_ISSUER_LOOK_ALIKES: readonly OtherIssuerLookAlike[] = ${JSON.stringify(otherIssuers.lookAlikes, null, 2)};
`;
}
