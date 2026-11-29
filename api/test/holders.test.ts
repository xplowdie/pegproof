import { describe, it, expect } from 'vitest';
import { ISSUER_FACTS } from '../src/curated.gen.js';
import { cardGroups, holderGroups, holderLine } from '../src/holders.js';
import type { IssuerId } from '../src/pill-types.js';

// Who holds each issuer's keys, grouped by holder (spec 2026-11-27 pages round, control visual "C").

const facts = (id: IssuerId) => ISSUER_FACTS.find((f) => f.issuer === id)!;

describe('holderGroups', () => {
  it('groups by address across chains and case; more powers first', () => {
    const g = holderGroups(facts('coinbase'));
    expect(g[0]!.address.startsWith('0x3846')).toBe(true);
    expect(g[0]!.questions).toEqual(['create', 'change', 'freeze']);
    // Six: the pauser and the key that keeps the blocklist the tokens check are two freeze keys.
    expect(g.length).toBe(6);
    const ondo = holderGroups(facts('ondo'));
    expect(ondo[0]!.address.startsWith('0x71a4')).toBe(true);
    expect(ondo[0]!.questions).toEqual(['create', 'freeze', 'multiplier']);
  });

  it('one holder listed in two cases and on two chains is one group', () => {
    const f = structuredClone(facts('xstocks'));
    const first = f.answers!.create.holders[0]!;
    f.answers!.freeze.holders.push({ ...first, address: first.address.toUpperCase().replace('0X', '0x'), chain_id: 56 });
    const g = holderGroups(f).find((x) => x.questions.length === 2)!;
    expect(g.questions).toEqual(['create', 'freeze']);
    expect(g.chain_ids).toEqual([1, 56]);
    expect(g.address).toBe(first.address.toLowerCase());
  });
});

describe('holderLine', () => {
  it('the holder line for the five issuers as read on 2026-11-26', () => {
    expect(holderLine(holderGroups(facts('coinbase')))).toBe('One key holds three powers; another holds two.');
    expect(holderLine(holderGroups(facts('ondo')))).toBe('A multisig needing 4 signatures holds three powers; another holds two.');
    expect(holderLine(holderGroups(facts('bstocks')))).toBe('One key holds three powers; two more hold two each.');
    expect(holderLine(holderGroups(facts('robinhood')))).toBe('11 holders; no key holds two powers.');
    expect(holderLine(holderGroups(facts('xstocks')))).toBe('5 holders; no key holds two powers.');
  });

  it('nothing read: the line says so', () => {
    expect(holderLine([])).toBe('Holders not read yet.');
  });
});

describe('cardGroups', () => {
  it('Coinbase: a key with several powers is its own card, first; single powers follow in question order', () => {
    const cards = cardGroups(holderGroups(facts('coinbase')));
    // The chips name the powers: the title says only who holds them.
    expect(cards.map((c) => c.title)).toEqual(['One key', 'One key', 'One key', 'Two single keys', 'One key']);
    expect(cards.map((c) => c.questions)).toEqual([['create', 'change', 'freeze'], ['create', 'change'], ['create'], ['freeze'], ['multiplier']]);
  });

  it('Robinhood: the two mint/burn addresses, then single keys of one power merged', () => {
    const cards = cardGroups(holderGroups(facts('robinhood')));
    expect(cards.map((c) => c.title)).toEqual([
      // Proxy contracts whose type was not read, but whose upgrader was: the title says so, once.
      'A contract whose code one key can replace',
      'A contract whose code one key can replace',
      'One key',
      'Two single keys',
      'Five single keys',
      'One key',
    ]);
    expect(cards.map((c) => c.questions)).toEqual([['create', 'freeze'], ['create', 'freeze'], ['create'], ['change'], ['freeze'], ['multiplier']]);
    expect(cards[4]!.holders).toHaveLength(5);
  });

  it('Ondo: multisigs and timelocks merge by kind, threshold and delay', () => {
    const titles = cardGroups(holderGroups(facts('ondo'))).map((c) => c.title);
    expect(titles[0]).toBe('A multisig needing 4 signatures');
    expect(titles).toContain('Two timelocks with a 2-hour delay');
    expect(titles).toContain('Two multisigs needing 1 signature');
  });
});
