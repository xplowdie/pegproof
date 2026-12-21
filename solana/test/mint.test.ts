import { effectiveMultiplier, parseMint, powersKey } from '../src/core/mint.js';
import type { RawAccount } from '../src/core/types.js';
import aaplx from './fixtures/mint-aaplx.json' with { type: 'json' };
import aaplon from './fixtures/mint-aaplon.json' with { type: 'json' };

const AAPLX = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';
const acc = (f: unknown) => structuredClone((f as { value: RawAccount }).value);

describe('parseMint', () => {
  it('reads AAPLx: Token-2022, its four keys, the delegate and the scheduled multiplier', () => {
    const p = parseMint(AAPLX, acc(aaplx));
    expect(p).toMatchObject({
      mint: AAPLX,
      program: 'token-2022',
      decimals: 8,
      mint_authority: '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj',
      freeze_authority: 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs',
      pause_authority: 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs',
      permanent_delegate: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq',
      multiplier_authority: 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS',
      transfer_hook_authority: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq',
      metadata_update_authority: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq',
      paused: false,
      transfer_hook_program: null,
      default_state: 'initialized',
      confidential_auto_approve: false,
      symbol: 'AAPLx',
    });
    expect(p.supply).toMatch(/^\d+$/);
    expect(p.multiplier).toMatch(/^\d+(\.\d+)?$/);
    expect(typeof p.new_multiplier_at).toBe('number');
  });

  it('reads the metadata pointer: who can move where wallets read the name and symbol, and where it points now', () => {
    const p = parseMint(AAPLX, acc(aaplx));
    expect(p.metadata_pointer_authority).toBe('5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq');
    expect(p.metadata_pointer_address).toBe(AAPLX);
  });

  it('reads the confidential transfer auditor: none on AAPLx, and the key when one is set', () => {
    expect(parseMint(AAPLX, acc(aaplx)).confidential_auditor).toBeNull();
    const a = acc(aaplx) as any;
    a.data.parsed.info.extensions.find((e: any) => e.extension === 'confidentialTransferMint').state.auditorElgamalPubkey = 'AuditorKey';
    expect(parseMint(AAPLX, a).confidential_auditor).toBe('AuditorKey');
  });

  it('reads AAPLon: no permanent delegate, one key for mint, pause and multiplier', () => {
    const p = parseMint('AAPLon', acc(aaplon));
    expect(p.permanent_delegate).toBeNull();
    expect(p.mint_authority).toBe('9foMHsSDq7nMg4WPusSz9eY7tyxyukqborA8GyU5cUxD');
    expect(p.pause_authority).toBe(p.mint_authority);
    expect(p.multiplier_authority).toBe(p.mint_authority);
  });

  it('a null account is missing, every other field null', () => {
    const p = parseMint('Gone', null);
    expect(p).toMatchObject({ mint: 'Gone', program: 'missing', supply: null, decimals: null, mint_authority: null, paused: null });
  });

  it('an SPL Token mint has no extensions', () => {
    const a = acc(aaplx) as any;
    a.owner = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    delete a.data.parsed.info.extensions;
    const p = parseMint(AAPLX, a);
    expect(p.program).toBe('spl-token');
    expect(p.permanent_delegate).toBeNull();
    expect(p.mint_authority).toBe('7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj');
  });

  it('a Token-2022 account that is not a parsed mint is unparsed, never "all powers revoked"', () => {
    const raw = acc(aaplx) as any;
    raw.data = ['AAAA', 'base64'];
    expect(parseMint(AAPLX, raw)).toMatchObject({ program: 'unparsed', mint_authority: null });
    const tokenAccount = acc(aaplx) as any;
    tokenAccount.data.parsed.type = 'account';
    expect(parseMint(AAPLX, tokenAccount).program).toBe('unparsed');
  });

  it('an account of another program is other', () => {
    const a = acc(aaplx) as any;
    a.owner = '11111111111111111111111111111111';
    expect(parseMint(AAPLX, a).program).toBe('other');
  });

  it('powersKey ignores supply and multiplier, sees a new delegate and a pause', () => {
    const a = parseMint(AAPLX, acc(aaplx));
    expect(powersKey({ ...a, supply: '1', multiplier: '2', new_multiplier: '3', new_multiplier_at: 4 })).toBe(powersKey(a));
    expect(powersKey({ ...a, permanent_delegate: 'Other' })).not.toBe(powersKey(a));
    expect(powersKey({ ...a, paused: true })).not.toBe(powersKey(a));
  });
});

describe('effectiveMultiplier', () => {
  it('is the new multiplier once its time has come, the old one before', () => {
    const p = parseMint(AAPLX, acc(aaplx));
    expect(effectiveMultiplier(p, Date.parse('2026-12-01T00:00:00Z') / 1000)).toBe('1.0038023030588032');
    expect(effectiveMultiplier(p, Date.parse('2026-11-01T00:00:00Z') / 1000)).toBe('1.0032690125398187');
  });

  it('is null without the extension', () => {
    expect(effectiveMultiplier(parseMint('Gone', null), 0)).toBeNull();
  });
});
