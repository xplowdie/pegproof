import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { FINDINGS_MD, METHODOLOGY_MD } from '../api/src/docs.gen.js';

describe('the served documents are the repository files', () => {
  it('api/src/docs.gen.ts matches FINDINGS.md and METHODOLOGY.md byte for byte (run `npm run gen` in api/)', () => {
    expect(FINDINGS_MD).toBe(readFileSync(new URL('../FINDINGS.md', import.meta.url), 'utf8'));
    expect(METHODOLOGY_MD).toBe(readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8'));
  });
});
