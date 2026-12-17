import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOtherIssuers, validateOtherIssuerSource, validateOtherIssuerSources, type OtherIssuerSource } from '../src/other-issuers.js';

const sourceRef = (as_of: string) => ({ url: 'https://example.test/source', as_of });

describe('other-issuers loader', () => {
  const A = '0x00000000000000000000000000000000000000a1';
  const ok = (): OtherIssuerSource => ({
    issuer: 'ondo', issuer_name: 'Ondo Global Markets', chain_id: 4663, source: sourceRef('2026-10-28'), verification: 'v',
    tokens: [{ ticker: 'AAAon', name: 'A (Ondo Tokenized)', underlying: 'AAA', address: A }], look_alikes: [],
  });

  it('accepts the real list', async () => {
    const real = await loadOtherIssuers(fileURLToPath(new URL('../sources/other-issuers', import.meta.url)));
    expect(real.map((s) => s.issuer)).toEqual(['ondo']);
  });

  it('refuses a source.url that is not https, an issuer that is not a lowercase slug, and a duplicate issuer', () => {
    expect(() => validateOtherIssuerSource({ ...ok(), source: { url: 'javascript:alert(1)', as_of: 'x' } })).toThrow(/https/);
    expect(() => validateOtherIssuerSource({ ...ok(), source: { url: 'http://example.test/a', as_of: 'x' } })).toThrow(/https/);
    expect(() => validateOtherIssuerSource({ ...ok(), issuer: 'Ondo!' })).toThrow(/slug/);
    expect(() => validateOtherIssuerSources([ok(), ok()])).toThrow(/more than one file/);
  });

  it('refuses an empty or unsafe issuer_name, underlying or look-alike string, and an uppercase address', () => {
    expect(() => validateOtherIssuerSource({ ...ok(), issuer_name: '' })).toThrow(/issuer_name/);
    expect(() => validateOtherIssuerSource({ ...ok(), issuer_name: '=cmd' })).toThrow(/formula-leading/);
    expect(() => validateOtherIssuerSource({ ...ok(), tokens: [{ ...ok().tokens[0]!, underlying: '' }] })).toThrow(/underlying/);
    const copy = { ticker: 'AAAon', name: 'A\u202e', address: A, imitates: A, evidence: 'e', sources: [] };
    expect(() => validateOtherIssuerSource({ ...ok(), look_alikes: [copy] })).toThrow(/bidi/);
    expect(() => validateOtherIssuerSource({ ...ok(), look_alikes: [{ ...copy, name: 'ok', imitates: A.toUpperCase() }] })).toThrow(/lowercase/);
  });

  it('names the file that does not parse', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oi-'));
    writeFileSync(path.join(dir, 'bad.json'), '{ nope');
    await expect(loadOtherIssuers(dir)).rejects.toThrow(/bad\.json/);
  });
});
