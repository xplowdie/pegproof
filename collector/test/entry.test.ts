import { describe, it, expect } from 'vitest';
import * as entry from '../src/index.js';

describe('the entry file', () => {
  // The Workers runtime reads every export of it as a handler: a number or a string stops `wrangler dev`.
  it('exports the worker and functions only', () => {
    const { default: worker, ...others } = entry;
    expect(Object.keys(worker).sort()).toEqual(['fetch', 'scheduled']);
    expect(Object.entries(others).filter(([, value]) => typeof value !== 'function').map(([name]) => name)).toEqual([]);
  });
});
