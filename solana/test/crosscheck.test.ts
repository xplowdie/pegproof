import { compareReads, confirmDisagreements } from '../src/core/crosscheck.js';
import { parseMint } from '../src/core/mint.js';
import type { RawAccount } from '../src/core/types.js';
import aaplx from './fixtures/mint-aaplx.json' with { type: 'json' };

const A = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';
const p = () => parseMint(A, structuredClone((aaplx as { value: RawAccount }).value));

describe('compareReads', () => {
  it('identical reads disagree on nothing', () => {
    expect(compareReads([p()], [p()], new Set())).toEqual([]);
  });

  it('ignores a multiplier or supply difference for a moved mint and reports one for an unmoved mint', () => {
    const second = { ...p(), multiplier: '9', supply: '1' };
    expect(compareReads([p()], [second], new Set([A]))).toEqual([]);
    expect(compareReads([p()], [second], new Set()).map((d) => d.field).sort()).toEqual(['multiplier', 'supply']);
  });

  it('skips a mint one provider could not parse', () => {
    expect(compareReads([p()], [{ ...p(), program: 'unparsed', permanent_delegate: null }], new Set())).toEqual([]);
  });

  it('always reports a delegate difference', () => {
    expect(compareReads([p()], [{ ...p(), permanent_delegate: 'X' }], new Set([A]))).toEqual([{ mint: A, field: 'permanent_delegate', primary: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', second: 'X' }]);
  });
});

describe('confirmDisagreements', () => {
  it('keeps only differences on the same mint and field in both hours', () => {
    const a = { mint: 'm1', field: 'paused', primary: 'false', second: 'true' };
    const b = { mint: 'm2', field: 'paused', primary: 'false', second: 'true' };
    const c = { mint: 'm1', field: 'supply', primary: '5', second: '6' };
    expect(confirmDisagreements([a, { ...c, primary: '4' }], [a, b, c])).toEqual([a, c]);
  });
});
