// Loader and validator for registry/sources/other-issuers/*.json: another issuer's own published
// contract list for Robinhood Chain, plus recorded copies of its tokens. Not part of the registry:
// the collector never reads it and registry.json does not list it. The generator, the copycat
// watch and the parity watch all read it through here, so a malformed file stops all three.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isSafeImpostorTicker } from './impostor-ticker.js';
import type { SourceRef } from './types.js';

export interface OtherIssuerSource {
  issuer: string;
  issuer_name: string;
  chain_id: number;
  source: SourceRef;
  verification: string;
  tokens: { ticker: string; name: string; underlying: string; address: string }[];
  look_alikes: { ticker: string; name: string; address: string; imitates: string; evidence: string; sources: SourceRef[] }[];
}

const LOWER_ADDRESS = /^0x[0-9a-f]{40}$/;
const SLUG = /^[a-z0-9-]+$/;

/** Throws on the first problem in one file's own shape. Cross-checks against the registry, the
 * catalogue and the impostors are buildOtherIssuers's. `s` is parsed JSON, so nothing is trusted. */
export function validateOtherIssuerSource(s: OtherIssuerSource): void {
  const who = typeof s?.issuer === 'string' ? s.issuer : '(no issuer)';
  const fail = (msg: string): never => { throw new Error(`other issuers: ${who}: ${msg}`); };
  if (typeof s.issuer !== 'string' || !SLUG.test(s.issuer)) fail(`issuer ${JSON.stringify(s?.issuer)} is not a lowercase slug`);
  if (s.chain_id !== 4663) fail(`it is for chain ${s.chain_id}, not 4663`);
  const safe = (v: unknown, what: string) => {
    if (typeof v !== 'string' || !isSafeImpostorTicker(v)) fail(`${what} is empty or has control, bidi or formula-leading characters (${JSON.stringify(v)})`);
  };
  safe(s.issuer_name, 'issuer_name');
  if (typeof s.source?.url !== 'string' || !/^https:\/\/[^\s]+$/.test(s.source.url)) fail(`source.url ${JSON.stringify(s.source?.url)} is not an https:// URL`);
  if (!Array.isArray(s.tokens) || !Array.isArray(s.look_alikes)) fail('tokens and look_alikes must be arrays');
  for (const t of s.tokens) {
    safe(t.ticker, 'ticker');
    safe(t.name, `${t.ticker} name`);
    safe(t.underlying, `${t.ticker} underlying`);
    if (typeof t.address !== 'string' || !LOWER_ADDRESS.test(t.address)) fail(`${t.ticker} address ${t.address} is not lowercase 0x + 40 hex`);
  }
  for (const l of s.look_alikes) {
    safe(l.ticker, 'look-alike ticker');
    safe(l.name, `${l.ticker} name`);
    for (const a of [l.address, l.imitates]) {
      if (typeof a !== 'string' || !LOWER_ADDRESS.test(a)) fail(`${l.ticker} address ${a} is not lowercase 0x + 40 hex`);
    }
  }
}

/** Every file's own shape, and the issuer slug unique across files. */
export function validateOtherIssuerSources(sources: readonly OtherIssuerSource[]): void {
  const seen = new Set<string>();
  for (const s of sources) {
    validateOtherIssuerSource(s);
    if (seen.has(s.issuer)) throw new Error(`other issuers: issuer ${s.issuer} appears in more than one file`);
    seen.add(s.issuer);
  }
}

/** Reads and validates every *.json in `dir`, ordered by file name. */
export async function loadOtherIssuers(dir: string): Promise<OtherIssuerSource[]> {
  const out: OtherIssuerSource[] = [];
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.json')).sort()) {
    try {
      out.push(JSON.parse(await readFile(path.join(dir, f), 'utf8')) as OtherIssuerSource);
    } catch (e) {
      throw new Error(`other issuers: ${f}: ${(e as Error).message}`);
    }
  }
  validateOtherIssuerSources(out);
  return out;
}
