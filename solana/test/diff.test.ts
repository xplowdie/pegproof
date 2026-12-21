import { diffPowers } from '../src/core/diff.js';
import { parseMint } from '../src/core/mint.js';
import type { RawAccount } from '../src/core/types.js';
import aaplx from './fixtures/mint-aaplx.json' with { type: 'json' };

const A = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';
const base = () => parseMint(A, structuredClone((aaplx as { value: RawAccount }).value));

describe('diffPowers', () => {
  it('first sight yields nothing', () => {
    expect(diffPowers(null, base())).toEqual([]);
  });

  it('an unchanged read yields nothing', () => {
    expect(diffPowers(base(), base())).toEqual([]);
  });

  it('a new delegate is one power change with old and new', () => {
    expect(diffPowers(base(), { ...base(), permanent_delegate: 'NewKey' })).toEqual([
      { mint: A, kind: 'power', field: 'permanent_delegate', old: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', new: 'NewKey' },
    ]);
  });

  it('a new metadata pointer authority is one power change', () => {
    expect(diffPowers(base(), { ...base(), metadata_pointer_authority: 'NewKey' })).toEqual([
      { mint: A, kind: 'power', field: 'metadata_pointer_authority', old: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', new: 'NewKey' },
    ]);
  });

  it('a confidential transfer auditor set is one power change', () => {
    expect(diffPowers(base(), { ...base(), confidential_auditor: 'AuditorKey' })).toEqual([
      { mint: A, kind: 'power', field: 'confidential_auditor', old: null, new: 'AuditorKey' },
    ]);
  });

  it('a field the stored read does not have yet is not a change', () => {
    const stored: Partial<ReturnType<typeof base>> = base();
    delete stored.metadata_pointer_authority;
    delete stored.metadata_pointer_address;
    expect(diffPowers(stored as ReturnType<typeof base>, base())).toEqual([]);
  });

  it('paused false→true is one power change on paused', () => {
    expect(diffPowers(base(), { ...base(), paused: true })).toEqual([{ mint: A, kind: 'power', field: 'paused', old: 'false', new: 'true' }]);
  });

  it('a supply move yields nothing', () => {
    expect(diffPowers(base(), { ...base(), supply: '1' })).toEqual([]);
  });

  it('a new scheduled multiplier yields multiplier changes for new_multiplier and new_multiplier_at', () => {
    const next = { ...base(), new_multiplier: '1.01', new_multiplier_at: 1800000000 };
    expect(diffPowers(base(), next).map((c) => [c.kind, c.field, c.new])).toEqual([
      ['multiplier', 'new_multiplier', '1.01'],
      ['multiplier', 'new_multiplier_at', '1800000000'],
    ]);
  });

  it('a mint gone is one missing change', () => {
    expect(diffPowers(base(), parseMint(A, null))).toEqual([{ mint: A, kind: 'missing', field: null, old: null, new: null }]);
  });

  it('a mint back is one back change', () => {
    expect(diffPowers(parseMint(A, null), base())).toEqual([{ mint: A, kind: 'back', field: null, old: null, new: null }]);
  });

  it('an unparsed read yields nothing either way', () => {
    const unparsed = { ...parseMint(A, null), program: 'unparsed' as const };
    expect(diffPowers(base(), unparsed)).toEqual([]);
    expect(diffPowers(unparsed, base())).toEqual([]);
  });

  it('a missing mint still missing yields nothing', () => {
    expect(diffPowers(parseMint(A, null), parseMint(A, null))).toEqual([]);
  });
});
