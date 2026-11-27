import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { METHODOLOGY_MD } from '../api/src/methodology.gen.js';

describe('the served methodology is the repository METHODOLOGY.md', () => {
  it('api/src/methodology.gen.ts matches METHODOLOGY.md byte for byte (run `npm run gen:methodology` in api/)', () => {
    expect(METHODOLOGY_MD).toBe(readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8'));
  });
});
