import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadIdentityNeedles, loadLocalIdentityNeedles, parseNeedles } from '../scripts/hygiene-needles.js';

describe('hygiene needles file', () => {
  it('skips blank lines and comments and trims the rest', () => {
    expect(parseNeedles('# note\n\n  alpha  \nbeta\n#gamma\n')).toEqual(['alpha', 'beta']);
  });

  it('refuses a missing file instead of returning nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'needles-'));
    expect(() => loadIdentityNeedles(dir)).toThrow(/missing/);
  });

  it('refuses a file with only comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'needles-'));
    writeFileSync(join(dir, '.hygiene-needles'), '# nothing here\n');
    expect(() => loadIdentityNeedles(dir)).toThrow(/no needles/);
  });

  it('the optional loader answers null for a missing file, so a fresh clone can skip the identity sweep', () => {
    const dir = mkdtempSync(join(tmpdir(), 'needles-'));
    expect(loadLocalIdentityNeedles(dir)).toBeNull();
  });

  it('the optional loader still refuses a file that is present but lists nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'needles-'));
    writeFileSync(join(dir, '.hygiene-needles'), '# nothing here\n');
    expect(() => loadLocalIdentityNeedles(dir)).toThrow(/no needles/);
  });

  it('the optional loader reads a present file like the strict one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'needles-'));
    writeFileSync(join(dir, '.hygiene-needles'), 'alpha\n# c\nbeta\n');
    expect(loadLocalIdentityNeedles(dir)).toEqual(['alpha', 'beta']);
  });
});
