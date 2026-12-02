import { classifyTx } from '../src/core/classify.js';
import type { RawTx } from '../src/core/types.js';
import mint from './fixtures/tx-mint.json' with { type: 'json' };
import burnOther from './fixtures/tx-burn_from_other.json' with { type: 'json' };
import freeze from './fixtures/tx-freeze.json' with { type: 'json' };
import thaw from './fixtures/tx-thaw.json' with { type: 'json' };
import setAuth from './fixtures/tx-set_authority.json' with { type: 'json' };
import create from './fixtures/tx-create_mint.json' with { type: 'json' };
import reference from './fixtures/tx-reference.json' with { type: 'json' };
import splOnly from './fixtures/tx-spl_token_only.json' with { type: 'json' };
import failed from './fixtures/tx-failed.json' with { type: 'json' };
import transferOwn from './fixtures/tx-transfer_own.json' with { type: 'json' };
import transferOther from './fixtures/tx-transfer_from_other-synthetic.json' with { type: 'json' };
import pause from './fixtures/tx-pause-synthetic.json' with { type: 'json' };
import resume from './fixtures/tx-resume-synthetic.json' with { type: 'json' };
import multiplier from './fixtures/tx-multiplier_update-synthetic.json' with { type: 'json' };

const tx = (f: unknown) => structuredClone(f) as RawTx;
const SIG = 'sig';
const MINT_7PT9 = '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj';
const KEY_JDQ1 = 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs';
const DELEGATE_5AMN = '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq';
const MULT_S7VY = 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS';
const KEY_9FOM = '9foMHsSDq7nMg4WPusSz9eY7tyxyukqborA8GyU5cUxD';
const KEY_51QV = '51QVCuHfL1FeNjd8BDeffCKhCcAYoULnVB3yjNhShiuK';
const XLVX = 'XsoRzfxCbygPoqB1D8pBqo95VpcP9fwMo7cLHkTuHnV';
const AAPLX = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';
const SPYON = 'k18WJUULWheRkSpSquYGdNNmtuE2Vbw1hpuUi92ondo';
const USDON = 'ZPFtoCe7WWqG4N3ZFRccS8T9SMBeHsd1Vmgv2i7ondo';
const LISTED = new Set([AAPLX, SPYON, USDON, 'XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1']);

describe('classifyTx', () => {
  it('xStocks mint: 7pt9 mints, signed directly', () => {
    const u = classifyTx(tx(mint), SIG, MINT_7PT9, LISTED);
    expect(u.length).toBeGreaterThan(0);
    expect(u.every((x) => x.kind === 'mint' && x.via === 'direct' && x.key === MINT_7PT9 && !x.failed)).toBe(true);
    expect(u[0].amount).toMatch(/^\d+$/);
    expect(u[0].to).toEqual(expect.any(String));
  });

  it("Ondo swap: 9foM burns USDon from CKW8's account and mints SPYon, through Ondo's program", () => {
    const u = classifyTx(tx(burnOther), SIG, KEY_9FOM, LISTED);
    expect(u.map((x) => x.kind).sort()).toEqual(['burn_from_other', 'mint']);
    expect(u.find((x) => x.kind === 'burn_from_other')).toMatchObject({ mint: USDON, amount: '4785830000', from_owner: expect.stringMatching(/^CKW8/), via: 'program:XzTT4XB8m7sLD2xi6snefSasaswsKCxx5Tifjondogm', listed: true });
    expect(u.find((x) => x.kind === 'mint')).toMatchObject({ mint: SPYON, amount: '6420939' });
  });

  it('Ondo freeze and thaw by 51QV through Squads, on a mint not on the list', () => {
    const f = classifyTx(tx(freeze), SIG, KEY_51QV, LISTED);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: 'freeze', via: 'squads', listed: false, mint: '12F5fd9mTPCXwfWXjJ42mDBeMYxgo45dxXUUkkYdondo', from: '7GiHUapLLCYEEh3PhEHcxqSmv8qbhu4ZoupBjoJ8DHMr' });
    expect(classifyTx(tx(thaw), SIG, KEY_51QV, LISTED)[0].kind).toBe('thaw');
  });

  it('set authority by JDq1 through Squads names the new key', () => {
    const u = classifyTx(tx(setAuth), SIG, KEY_JDQ1, LISTED);
    expect(u).toHaveLength(4);
    expect(u[0]).toMatchObject({ kind: 'set_authority', via: 'squads', new_authority: MINT_7PT9, detail: 'mintTokens' });
  });

  it('the XLVx creation is a create_mint for 5aMN, not a use of its powers', () => {
    const u = classifyTx(tx(create), SIG, DELEGATE_5AMN, LISTED);
    expect(u.map((x) => x.kind)).toEqual(['create_mint']);
    expect(u[0]).toMatchObject({ mint: XLVX, detail: 'XLVx', listed: false, from: MULT_S7VY });
  });

  it('a creation of a listed mint is not reported', () => {
    expect(classifyTx(tx(create), SIG, DELEGATE_5AMN, new Set([...LISTED, XLVX]))).toEqual([]);
  });

  it('a transaction that only pays the key is nothing', () => {
    expect(classifyTx(tx(reference), SIG, KEY_51QV, LISTED)).toEqual([]);
  });

  it('classic SPL Token thaws by the same key are ignored', () => {
    expect(classifyTx(tx(splOnly), SIG, KEY_51QV, LISTED)).toEqual([]);
  });

  it("a transfer of the key's own tokens is transfer, another owner's is transfer_from_other", () => {
    expect(classifyTx(tx(transferOwn), SIG, MULT_S7VY, LISTED)[0]).toMatchObject({ kind: 'transfer', amount: '28900000000', via: 'direct' });
    expect(classifyTx(tx(transferOther), SIG, DELEGATE_5AMN, LISTED)[0]).toMatchObject({ kind: 'transfer_from_other', from_owner: MULT_S7VY, to: '4gcfMhiSEzJoT2gGBR72xhHvsJ9hQccEZm93WzqNkyDh' });
  });

  it('pause, resume and a multiplier update are recognised', () => {
    expect(classifyTx(tx(pause), SIG, KEY_51QV, LISTED)[0]).toMatchObject({ kind: 'pause', mint: AAPLX, via: 'squads', listed: true });
    expect(classifyTx(tx(resume), SIG, KEY_51QV, LISTED)[0].kind).toBe('resume');
    expect(classifyTx(tx(multiplier), SIG, MINT_7PT9, LISTED)[0]).toMatchObject({ kind: 'multiplier_update', detail: '1.0045' });
  });

  it('a failed Squads transaction with no Token-2022 instruction is nothing; a failed freeze keeps failed true', () => {
    expect(classifyTx(tx(failed), SIG, KEY_51QV, LISTED)).toEqual([]);
    const t = tx(freeze);
    t.meta!.err = { InstructionError: [3, { Custom: 1 }] };
    expect(classifyTx(t, SIG, KEY_51QV, LISTED).every((x) => x.failed)).toBe(true);
  });

  it('amounts above 2^53 stay exact', () => {
    const t = tx(mint) as any;
    t.transaction.message.instructions[2].parsed.info.amount = '18446744073709551615';
    expect(classifyTx(t, SIG, MINT_7PT9, LISTED)[0].amount).toBe('18446744073709551615');
  });

  it('carries slot, block time and signature', () => {
    const u = classifyTx(tx(mint), 'theSig', MINT_7PT9, LISTED)[0];
    expect(u).toMatchObject({ signature: 'theSig', slot: (mint as any).slot, block_time: (mint as any).blockTime });
  });
});
