import { describe, it, expect } from 'vitest';
import { designMark, liveMark, MARK_WORDS, markWords, QUESTIONS, shortAnswer, sliceMark, worstMark, type ControlEvidence, type Holder } from '../src/control.js';
import type { Pill } from '../src/pills.js';

const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);
const holder = (over: Partial<Holder> = {}): Holder => ({ address: A, chain_id: 1, role: 'minter', kind: 'eoa', threshold: null, delay_s: null, ...over });
const ev = (over: Partial<ControlEvidence>): ControlEvidence => ({ possible: true, holders: [], limit: null, ...over });
const pill = (red: number, open: number): Pill =>
  ({ name: 'minters', state: red ? 'red' : open ? 'open' : 'green', red, open, checked: 1, total: 1, basis: '', items: [], asOf: null, note: null }) as Pill;

describe('the five questions', () => {
  it('in order, with their words', () => {
    expect(QUESTIONS.map((q) => q.text)).toEqual([
      'Who can create tokens?',
      'Can the contract be changed?',
      'Can tokens be frozen or taken?',
      'Who sets the multiplier?',
      'Does supply match history?',
    ]);
    expect(MARK_WORDS).toEqual({ green: 'protected, or not possible', orange: 'one key', open: 'open question', red: 'exception', grey: 'not read yet' });
  });
});

describe('the words of a state', () => {
  it('supply is measured: it matches, does not match, or is not checked yet; the design questions use the general words', () => {
    expect(markWords('supply', 'green')).toBe('matches');
    expect(markWords('supply', 'red')).toBe('does not match');
    expect(markWords('supply', 'grey')).toBe('not checked yet');
    expect(markWords('create', 'green')).toBe(MARK_WORDS.green);
    expect(markWords('freeze', 'orange')).toBe('one key');
  });
});

describe('designMark: a limit counts only if it is protected itself (maintainer, 11-10)', () => {
  it('not read is grey', () => {
    expect(designMark({ possible: null, holders: [], limit: null })).toBe('grey');
  });
  it('not possible is green', () => {
    expect(designMark(ev({ possible: false }))).toBe('green');
  });
  it('one EOA, no limit, is orange', () => {
    expect(designMark(ev({ holders: [holder()] }))).toBe('orange');
  });
  it('a 2-of-3 multisig is green; a 1-of-2 is orange', () => {
    expect(designMark(ev({ holders: [holder({ kind: 'multisig', threshold: 2 })] }))).toBe('green');
    expect(designMark(ev({ holders: [holder({ kind: 'multisig', threshold: 1 })] }))).toBe('orange');
  });
  it('a timelock with a delay is green; with 0 delay is orange', () => {
    expect(designMark(ev({ holders: [holder({ kind: 'timelock', delay_s: 172_800 })] }))).toBe('green');
    expect(designMark(ev({ holders: [holder({ kind: 'timelock', delay_s: 0 })] }))).toBe('orange');
  });
  it('an allowance one key can raise is orange; one only a 2-of-3 can raise is green', () => {
    const limit = (changer: Holder) => ({ text: 'each minter has a 24-hour allowance', changers: [changer] });
    expect(designMark(ev({ holders: [holder()], limit: limit(holder({ address: B, role: 'admin' })) }))).toBe('orange');
    expect(designMark(ev({ holders: [holder()], limit: limit(holder({ address: B, role: 'admin', kind: 'multisig', threshold: 2 })) }))).toBe('green');
  });
  it('a known single key decides even when another holder is not read; a limit whose changers are not read keeps it grey', () => {
    expect(designMark(ev({ holders: [holder(), holder({ address: B, kind: 'unknown' })] }))).toBe('orange');
    expect(designMark(ev({ holders: [holder()], limit: { text: 'each minter has a 24-hour allowance', changers: [] } }))).toBe('grey');
  });

  it('a protected limit makes it green only when every holder is known to go through it', () => {
    const limit = { text: 'rate limit', changers: [holder({ address: B, role: 'configurer', kind: 'multisig', threshold: 4 })] };
    expect(designMark(ev({ holders: [holder()], limit }))).toBe('green');
    expect(designMark(ev({ holders: [holder(), holder({ address: B, kind: 'unknown' })], limit }))).toBe('grey');
  });

  it('an unknown holder or changer is grey, never green', () => {
    expect(designMark(ev({ holders: [holder({ kind: 'unknown' })] }))).toBe('grey');
    expect(designMark(ev({ holders: [] }))).toBe('grey');
    expect(designMark(ev({ holders: [holder()], limit: { text: 'cap', changers: [holder({ kind: 'unknown' })] } }))).toBe('grey');
    expect(designMark(ev({ holders: [holder({ kind: 'multisig', threshold: 2 }), holder({ address: B, kind: 'unknown' })] }))).toBe('grey');
  });
});

describe('live states', () => {
  it('a pill with exceptions is red, with open questions is open, otherwise nothing', () => {
    expect(liveMark(pill(1, 1))).toBe('red');
    expect(liveMark(pill(0, 2))).toBe('open');
    expect(liveMark(pill(0, 0))).toBeNull();
    expect(liveMark(null)).toBeNull();
  });
  it('live red beats any design mark; live open beats orange and green', () => {
    expect(sliceMark('green', 'open')).toBe('open');
    expect(sliceMark('orange', 'red')).toBe('red');
    expect(sliceMark('grey', null)).toBe('grey');
    expect(sliceMark('grey', 'open')).toBe('open');
  });
  it('worstMark: red > open > orange > green > grey', () => {
    expect(worstMark(['green', 'orange'])).toBe('orange');
    expect(worstMark(['grey', 'green'])).toBe('green');
    expect(worstMark(['open', 'red', 'green'])).toBe('red');
    expect(worstMark(['orange', 'open'])).toBe('open');
    expect(worstMark([])).toBe('grey');
  });
});

describe('shortAnswer: two or three words, the sentence stays one tap away', () => {
  const ms = (threshold: number) => holder({ kind: 'multisig', threshold });
  const tl = (delay_s: number) => holder({ kind: 'timelock', delay_s });
  it('what the checks saw comes first', () => {
    expect(shortAnswer(ev({ holders: [holder()] }), 'open')).toBe('Open question');
    expect(shortAnswer(ev({ holders: [holder()] }), 'red')).toBe('Exception');
  });
  it('impossible, or not read', () => {
    expect(shortAnswer(ev({ possible: false }), 'green')).toBe('Not possible');
    expect(shortAnswer(ev({ possible: null }), 'grey')).toBe('Not read yet');
    expect(shortAnswer(ev({ holders: [] }), 'grey')).toBe('Not read yet');
    expect(shortAnswer(ev({ holders: [holder({ kind: 'unknown' })] }), 'grey')).toBe('Not read yet');
  });
  it('one key', () => {
    expect(shortAnswer(ev({ holders: [holder()] }), 'orange')).toBe('One key');
  });
  it('a timelock names its shortest delay', () => {
    expect(shortAnswer(ev({ holders: [tl(7200)] }), 'green')).toBe('2-hour timelock');
    expect(shortAnswer(ev({ holders: [tl(172_800), tl(259_200)] }), 'green')).toBe('2-day timelock');
    expect(shortAnswer(ev({ holders: [tl(1800)] }), 'green')).toBe('30-minute timelock');
    // Never rounded up: a 90-minute delay is not a 2-hour one.
    expect(shortAnswer(ev({ holders: [tl(5400)] }), 'green')).toBe('90-minute timelock');
    expect(shortAnswer(ev({ holders: [tl(30)] }), 'green')).toBe('30-second timelock');
  });
  it('multisigs name their smallest threshold', () => {
    expect(shortAnswer(ev({ holders: [ms(3), ms(5)] }), 'green')).toBe('3 signatures');
  });
  it('a protected limit in front of an unprotected key', () => {
    const limited = ev({ holders: [holder()], limit: { text: 'cap', changers: [ms(2)] } });
    expect(designMark(limited)).toBe('green');
    expect(shortAnswer(limited, 'green')).toBe('Limited');
  });
});
