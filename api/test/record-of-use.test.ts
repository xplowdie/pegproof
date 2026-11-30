import { describe, it, expect } from 'vitest';
import { coinbaseUseLines, datedUseLines, renderBlockedList, useLines, type UseLine } from '../src/record-of-use.js';
import type { B20View } from '../src/b20-read.js';
import { renderBlockedPage } from '../src/render/issuer-answers.js';
import { RECORD, NEW_CONTRACT, acct, ref } from './helpers/control-record.js';

const NOW = new Date('2026-11-18T20:00:00.000Z');

const text = (lines: UseLine[]) => lines.map((l) => l.text);

describe("Robinhood's record of use, line by line", () => {
  it('freeze: the pause of every token, the blocks, and burns taken from a holder', () => {
    expect(text(useLines('freeze', RECORD, NOW))).toEqual([
      'Paused every token: once, on 30 June 2026, for 69 seconds.',
      'Blocked 178 addresses since 21 May 2026, 175 still blocked; last on 2 November 2026.',
      'Burns taken from a holder: none of 119,209 since block 144,211.',
      'Pause one token: not read yet.',
      'Price-oracle pause: not read yet.',
    ]);
    expect(useLines('freeze', RECORD, NOW).map((l) => l.status)).toEqual(['adds', 'adds', 'adds', 'unchecked', 'unchecked']);
    expect(useLines('freeze', RECORD, NOW)[0]!.stamp).toEqual({ block: 117_602_293, time: '2026-11-18T19:50:00.000Z' });
    expect(useLines('freeze', RECORD, NOW)[2]!.stamp).toEqual({ block: 117_605_342, time: '2026-11-18T19:40:00.000Z' });
  });

  it('change: the code, never replaced', () => {
    expect(text(useLines('change', RECORD, NOW))).toEqual(['Code replaced: never since 21 May 2026.']);
  });

  it("create: role changes, the last day's grants to one account joined", () => {
    expect(text(useLines('create', RECORD, NOW))).toEqual([
      `Roles changed 23 times since 21 May 2026; last on 10 November 2026: MINTER_ROLE and BURNER_ROLE to ${NEW_CONTRACT}.`,
    ]);
  });

  it('multiplier and supply carry no record', () => {
    expect(useLines('multiplier', RECORD, NOW)).toEqual([]);
    expect(useLines('supply', RECORD, NOW)).toEqual([]);
  });

  it('not read, not complete or more than 2 hours behind: the dashed state, never "none"', () => {
    const notRead: UseLine = { status: 'unchecked', text: 'Record of use not read yet.', stamp: null, detail: null };
    expect(useLines('freeze', null, NOW)).toEqual([notRead]);
    expect(useLines('freeze', undefined, NOW)).toEqual([notRead]);
    expect(useLines('freeze', { ...RECORD, complete: false }, NOW)).toEqual([notRead]);
    const behind = useLines('freeze', { ...RECORD, read_at: '2026-11-18T17:00:00.000Z' }, NOW);
    expect(behind).toHaveLength(1);
    expect(behind[0]!.status).toBe('unchecked');
    expect(behind[0]!.text).toBe('Record of use not read since 18 November 2026.');
    expect(useLines('multiplier', null, NOW)).toEqual([]);
  });

  it('a burn from another account is not classified yet, never "none"', () => {
    const odd = { ...RECORD, burns: { ...RECORD.burns, total: 119_210, other_accounts: [{ account: acct(0xabc), count: 1, last_block: 117_500_000 }] } };
    const lines = useLines('freeze', odd, NOW);
    expect(lines[2]).toMatchObject({ status: 'unchecked', text: 'Burns from other accounts: 1, not classified yet.' });
  });

  it('counts above one read as times, and dates the last use', () => {
    const twice = { ...RECORD, paused: { count: 2, uses: [...RECORD.paused.uses, { paused: ref(700_000, '2026-07-02T08:00:00.000Z'), unpaused: null }] } };
    expect(useLines('freeze', twice, NOW)[0]!.text).toBe('Paused every token: 2 times; last on 2 July 2026.');
    const replaced = { ...RECORD, code: { changes: 1, implementation: acct(77), last_change: ref(117_000_000, '2026-11-17T00:00:00.000Z') } };
    expect(text(useLines('change', replaced, NOW))).toEqual(['Code replaced: once since 21 May 2026; last on 17 November 2026.']);
  });

  it('the blocked line points to the page listing the still-blocked addresses, and lists none itself', () => {
    const blocks = useLines('freeze', RECORD, NOW)[1]!;
    expect(blocks.detail).toBe('<p class="ans-more"><a href="/robinhood/blocked">The 175 blocked addresses</a></p>');
  });

  it('the blocked page lists every still-blocked address whole, each with its explorer link', () => {
    const list = renderBlockedList(RECORD);
    expect(list.match(/<li>/g)).toHaveLength(175);
    expect(list).toContain(`https://robinhoodchain.blockscout.com/address/${acct(4)}`);
    expect(list).toContain(`>${acct(4)}</a>`);
    expect(list).not.toContain('·');
  });

  it('/robinhood/blocked: the count as its title, every listed address, the block it was read at, the way back to the evidence', () => {
    const page = renderBlockedPage(RECORD, NOW);
    expect(page).toContain('<h1>The 175 blocked addresses</h1>');
    expect(page.match(/<li>/g)).toHaveLength(175);
    expect(page).toContain('Read at block 117,602,293, 10 min ago');
    expect(page).toContain('<a href="/robinhood#how-freeze">');
    expect(renderBlockedPage(null, NOW)).toContain('Record of use not read yet.');
  });

  it('a capped list says how many it shows, and the count stays exact', () => {
    const capped = { ...RECORD, blocked: { ...RECORD.blocked, still_blocked: RECORD.blocked.still_blocked.slice(0, 100), still_blocked_count: 600, addresses: 610 } };
    const [, blocks] = useLines('freeze', capped, NOW);
    expect(blocks!.text).toBe('Blocked 610 addresses since 21 May 2026, 600 still blocked; last on 2 November 2026.');
    expect(blocks!.detail).toContain('<a href="/robinhood/blocked">The latest 100 of 600 blocked addresses</a>');
    expect(renderBlockedList(capped).match(/<li>/g)).toHaveLength(100);
  });
});

const DKNGC = '0xb2000000000000000000009b870441031d4d8a41';
const ADMIN_TX = (c: string) => '0x' + c.repeat(64);
/** Coinbase's two 5 October takes of DKNGc, as the B20 summary carries them (block_time in seconds). */
const TAKES = [
  { address: DKNGC, symbol: 'DKNGc', event: 'Seized' as const, block: 52_217_012, block_time: 1_791_223_371, tx_hash: ADMIN_TX('1'), from: '0x3f81c5d9378eaeb5051ea0d6cace7e146daef098', amount: '1290264', listed: false },
  { address: DKNGC, symbol: 'DKNGc', event: 'Seized' as const, block: 52_217_028, block_time: 1_791_223_403, tx_hash: ADMIN_TX('2'), from: '0x35b9ba2970fbc8fd8a32ae3fd6a3be8a07b20564', amount: '45', listed: false },
];
/** A take on a listed token, a day later (made up: none is known). */
const LISTED_TAKE = { address: '0xb200000000000000000000c2e324d24d7eecd1fb', symbol: 'TSLAc', event: 'Seized' as const, block: 52_260_000, block_time: 1_791_309_771, tx_hash: ADMIN_TX('3'), from: '0x00000000000000000000000000000000000000aa', amount: '7', listed: true };
const view = (takes: unknown[] | undefined): B20View => ({
  summary: { version: 1, built_at: '2026-11-19T08:00:00.000Z', list: { last_check_day: '2026-11-19', last_ok_at: null, tokens: 87 }, tokens: [], ...(takes ? { takes } : {}) } as unknown as B20View['summary'],
  lastBlock: 53_400_000,
  cursorTime: '2026-11-19T07:55:00.000Z',
});

describe("Coinbase's record of use: its takes, from the B20 summary", () => {
  it('the two DKNGc seizures: a count, the last day and its token, stamped at the monitor\'s block', () => {
    const [line, ...rest] = coinbaseUseLines(view(TAKES), NOW);
    expect(rest).toEqual([]);
    expect(line).toMatchObject({ status: 'adds', text: 'Seized tokens not on its list 2 times; last on 5 October 2026 (DKNGc).', stamp: { block: 53_400_000, time: '2026-11-19T07:55:00.000Z' } });
    expect(line!.detail).toContain('<summary>The 2 seizures</summary>');
    for (const t of TAKES) {
      expect(line!.detail).toContain(`https://basescan.org/tx/${t.tx_hash}`);
      expect(line!.detail).toContain(`>${t.from}</a>`);
    }
    expect(line!.detail).toContain('5 October 2026, 18:02 UTC');
  });

  it('one seizure reads once, with its day', () => {
    expect(coinbaseUseLines(view([TAKES[0]]), NOW)[0]!.text).toBe('Seized tokens not on its list once, on 5 October 2026 (DKNGc).');
  });

  it('a burn from a blocked account is not counted as a seizure', () => {
    const burned = { ...TAKES[1]!, event: 'BurnedBlocked' as const };
    expect(coinbaseUseLines(view([TAKES[0], burned]), NOW)[0]!.text).toBe('Seized tokens not on its list once, on 5 October 2026 (DKNGc).');
  });

  it('takes on listed tokens count too, and the line says how many were on tokens off its list', () => {
    expect(coinbaseUseLines(view([LISTED_TAKE]), NOW)[0]!.text).toBe('Seized tokens once, on 6 October 2026 (TSLAc).');
    const [line] = coinbaseUseLines(view([...TAKES, LISTED_TAKE]), NOW);
    expect(line!.text).toBe('Seized tokens 3 times, 2 times on a token not on its list; last on 6 October 2026 (TSLAc).');
    expect(line!.detail).toContain('DKNGc, not on its list, from');
    expect(line!.detail).toContain('TSLAc from');
  });

  it('a take stays once its token is listed: it reads as a take on its tokens, no longer "not on its list"', () => {
    expect(coinbaseUseLines(view(TAKES.map((t) => ({ ...t, listed: true }))), NOW)[0]!.text).toBe('Seized tokens 2 times; last on 5 October 2026 (DKNGc).');
  });

  it('no line when the switch is off, the summary is missing or older, or there is no take: never "none"', () => {
    expect(coinbaseUseLines(null, NOW)).toEqual([]);
    expect(coinbaseUseLines({ summary: null, lastBlock: null, cursorTime: null }, NOW)).toEqual([]);
    expect(coinbaseUseLines(view(undefined), NOW)).toEqual([]);
    expect(coinbaseUseLines(view([]), NOW)).toEqual([]);
  });
});

describe("Ondo's and xStocks' dated record of use", () => {
  it('a dated use reads "{text} Read on {read_on}." with no proof stamp', () => {
    const uses = [{ text: 'On Ethereum, code replaced once since 1 July 2025, on 1,516 tokens; last on 4 November 2026.', read_on: '2026-11-19', block: 26_447_895 }];
    expect(datedUseLines(uses)).toEqual([{ status: 'adds', text: 'On Ethereum, code replaced once since 1 July 2025, on 1,516 tokens; last on 4 November 2026. Read on 2026-11-19.', stamp: null, detail: null }]);
    expect(datedUseLines(undefined)).toEqual([]);
  });
});

describe('fix pass: what the record cannot back is not said', () => {
  it('a burn count more than 2 hours old keeps its count in the dashed state, never a current "none"', () => {
    const old = { ...RECORD, burns: { ...RECORD.burns, counted_at: '2026-11-18T00:10:00.000Z' } };
    const burns = useLines('freeze', old, NOW)[2]!;
    expect(burns).toMatchObject({ status: 'unchecked', text: 'Burns taken from a holder: none of 119,209 since block 144,211 when last counted, on 18 November 2026; not counted since.' });
  });

  it('once the role list is capped, the record starts at its block, not at the oldest change listed', () => {
    const capped = { ...RECORD, roles: { ...RECORD.roles, granted: 60, changes: RECORD.roles.changes.slice(0, 2) } };
    expect(text(useLines('change', capped, NOW))).toEqual(['Code replaced: never since block 7,662.']);
    expect(useLines('freeze', capped, NOW)[1]!.text).toBe('Blocked 178 addresses since block 7,662, 175 still blocked; last on 2 November 2026.');
  });
});
