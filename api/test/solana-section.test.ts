import { describe, it, expect } from 'vitest';
import { renderSolanaSection } from '../src/render/solana-section.js';
import { D, NINE, ONDO, row, XSTOCKS } from './helpers/solana-summaries.js';

describe('the On Solana section', () => {
  it('for xStocks shows the delegate row with 5aMN…FvEq on 1,520 of 1,520 and the mint key signs directly', () => {
    const html = renderSolanaSection(XSTOCKS);
    expect(html).toContain('<h2 id="on-solana-h">On Solana</h2>');
    expect(html).toMatch(/Move or burn any holder&#39;s tokens<\/th><td><a href="https:\/\/solscan\.io\/account\/5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq" title="5aMN[^"]*">5aMN…FvEq<\/a><\/td><td>1,520 of 1,520<\/td>/);
    expect(html).toMatch(/Mint new tokens<\/th><td><a [^>]*>7pt9…taCj<\/a><\/td><td>1,520 of 1,520<\/td><td>signs directly<\/td>/);
    expect(html).toContain('through a Squads multisig');
    expect(html).toContain('1,520 tokens · list as of 2026-11-26 · all tokens read every 10 minutes, keys watched every minute · last read 2026-12-01 18:00 UTC');
    expect(html).toContain('Paused now: none');
    expect(html).toContain('Multiplier changes in the last 24 hours: 3');
    expect(html).toContain('none set today');
    expect(html).toContain('href="https://github.com/xplowdie/token2022-powers"');
  });

  it('for Ondo shows 9foM…cUxD on 1 of 484 (USDon) and No permanent delegate on 483 tokens', () => {
    const html = renderSolanaSection(ONDO);
    expect(html).toContain('1 of 484 (USDon)');
    expect(html).toContain('No permanent delegate</td><td>483 of 484</td>');
    expect(html).toContain('through program XzTT…dogm');
  });

  it('a summary with no delegate anywhere says No one: no permanent delegate', () => {
    const html = renderSolanaSection({ ...ONDO, keys: [row('delegate', null, 484)] });
    expect(html).toContain('No one: no permanent delegate');
  });

  it('250 burns from one owner show as one line with 250 times', () => {
    const html = renderSolanaSection(ONDO);
    expect(html).toMatch(/9foM…cUxD<\/code> burned from accounts of <code[^>]*>CKW8…xxxx<\/code>: 250 times, last 2026-[^<]* UTC <a href="https:\/\/solscan\.io\/tx\/SigBurn">transaction<\/a>/);
  });

  it('sources disagree shows only when the summary has confirmed differences', () => {
    expect(renderSolanaSection(XSTOCKS)).not.toContain('Sources disagree');
    const html = renderSolanaSection({ ...XSTOCKS, sources: { checked_at: '2026-12-01T19:05:00.000Z', disagree: [{ mint: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', field: 'permanent_delegate', primary: D, second: 'Other' }] } });
    expect(html).toContain('Sources disagree');
  });

  it('an unwatched key says not watched, not idle', () => {
    expect(renderSolanaSection(XSTOCKS)).toMatch(/Change the multiplier<\/th><td><a [^>]*>S7vY…uRaS<\/a><\/td><td>1,520 of 1,520<\/td><td>not watched<\/td>/);
  });

  it('says how many groups and changes are not shown, and which keys have transactions waiting', () => {
    const html = renderSolanaSection({ ...ONDO, use_groups_total: 26, changes_total: 31, changes: [{ mint: 'm', kind: 'power', field: 'paused', old: 'false', new: 'true', symbol: 'USDon', slot: 1, seen_at: '2026-12-01T10:00:00.000Z' }], backlog: [{ key: NINE, waiting: 120 }] });
    expect(html).toContain('and 25 more');
    expect(html).toContain('and 30 more');
    expect(html).toMatch(/Waiting to be read: <code[^>]*>9foM…cUxD<\/code> 120 transactions/);
  });

  it('a token made off the list names who paid for its creation', () => {
    const html = renderSolanaSection({ ...XSTOCKS, created_off_list: [{ signature: 'SigNew', slot: 9, block_time: 1, key: D, kind: 'create_mint', mint: 'NewMint1111111111111111111111111111111111', listed: false, amount: null, from: 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS', from_owner: null, to: null, new_authority: null, detail: 'XLVx', via: 'direct', failed: false }] });
    expect(html).toMatch(/Tokens created naming these keys and not on the list: XLVx, paid by <code[^>]*>S7vY…uRaS<\/code>/);
    expect(html).toContain('anyone can create a token naming a key');
  });

  const notable = (over: object) => ({ signature: 'SigFreeze', slot: 1, block_time: 1_777_582_560, key: '51QVCuHfL1FeNjd8BDeffCKhCcAYoULnVB3yjNhShiuK', kind: 'freeze', mint: '12F5fd9mTPCXwfWXjJ42mDBeMYxgo45dxXUUkkYdondo', listed: false, amount: null, from: '7GiHUapLLCYEEh3PhEHcxqSmv8qbhu4ZoupBjoJ8DHMr', from_owner: null, to: null, new_authority: null, detail: null, via: 'squads', failed: false, count: 1, symbol: null, ...over }) as any;

  it('lists the newest freezes, pauses and key changes of any date, naming the token', () => {
    const html = renderSolanaSection({ ...ONDO, notable: [notable({})] });
    expect(html).toContain('Freezes, pauses and key changes');
    expect(html).toMatch(/2026-04-30 20:56 UTC <code[^>]*>51QV…hiuK<\/code> froze an account <code[^>]*>7GiH…DHMr<\/code> on <code[^>]*>12F5…ondo<\/code> \(not on the list\) through a Squads multisig <a href="https:\/\/solscan\.io\/tx\/SigFreeze">transaction<\/a>/);
    expect(renderSolanaSection({ ...ONDO, notable: [notable({ kind: 'pause', from: null, listed: true, symbol: 'USDon', mint: 'USDonMint' })] })).toMatch(/paused <strong>USDon<\/strong>/);
    expect(renderSolanaSection({ ...ONDO, notable: [notable({ count: 10 })] })).toContain('froze 10 accounts');
  });

  it('an authority change says which power and to whom, and a removal says removed', () => {
    const handed = renderSolanaSection({ ...ONDO, notable: [notable({ kind: 'set_authority', from: null, detail: 'mintTokens', new_authority: '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj' })] });
    expect(handed).toMatch(/handed the mintTokens authority to <code[^>]*>7pt9…taCj<\/code>/);
    const removed = renderSolanaSection({ ...ONDO, notable: [notable({ kind: 'set_authority', from: null, detail: 'freezeAccount', new_authority: null })] });
    expect(removed).toContain('removed the freezeAccount authority');
    expect(removed).not.toContain('handed');
  });

  it('with transactions still waiting, the empty list does not claim there were none', () => {
    expect(renderSolanaSection({ ...ONDO, notable: [], backlog: [{ key: NINE, waiting: 5 }] })).toContain('None in the transactions read so far.');
    expect(renderSolanaSection({ ...ONDO, notable: [] })).toContain('None since the keys were first watched.');
  });

  it('uses no verdict words', () => {
    for (const s of [XSTOCKS, ONDO]) expect(renderSolanaSection(s)).not.toMatch(/risky|safe|malicious|suspicious|dangerous/i);
  });

  it('escapes what comes from the chain', () => {
    const html = renderSolanaSection({ ...ONDO, keys: [row('delegate', NINE, 1, null, ['<b>X</b>'])] });
    expect(html).not.toContain('<b>X</b>');
  });
});
