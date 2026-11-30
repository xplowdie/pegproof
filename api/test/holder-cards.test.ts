import { describe, it, expect } from 'vitest';
import { ISSUER_FACTS } from '../src/curated.gen.js';
import { cardGroups, holderGroups, type HolderGroup } from '../src/holders.js';
import { renderHolderCards } from '../src/render/holder-cards.js';
import { PAGE_CSS } from '../src/render/styles.js';
import type { IssuerId } from '../src/pill-types.js';

// "Who holds the keys" (spec 2026-11-27 pages round, control visual "C"), issuer pages only.

const facts = (id: IssuerId) => ISSUER_FACTS.find((f) => f.issuer === id)!;
const cards = (id: IssuerId) => cardGroups(holderGroups(facts(id)));
const ONE_KEY = { create: 'orange', change: 'orange', freeze: 'orange', multiplier: 'open' } as const;

describe('renderHolderCards', () => {
  it("Coinbase: the first card, its powers as chips in the tiles' colours, the key short and linked to Base's explorer", () => {
    const html = renderHolderCards(cards('coinbase'), ONE_KEY);
    const admin = holderGroups(facts('coinbase'))[0]!.address;
    expect(html.startsWith('<ul class="holder-cards">')).toBe(true);
    expect((html.match(/<li class="hcard/g) ?? []).length).toBe(5);
    const first = html.slice(html.indexOf('<li class="hcard'), html.indexOf('</li>', html.indexOf('<li class="hcard')));
    expect(first).toContain('<li class="hcard hcard-multi">');
    expect(first).toContain('<p class="hcard-t">One key</p>');
    expect([...first.matchAll(/<span class="hchip ct-([a-z]+)">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]])).toEqual([['onekey', 'Who mints'], ['onekey', 'Code change'], ['onekey', 'Freeze']]);
    expect(first).toContain(`<a href="https://basescan.org/address/${admin}">${admin.slice(0, 6)}…${admin.slice(-4)}</a>`);
    expect(first).toContain('Base');
    expect(html).toContain('<span class="hchip ct-open">Multiplier</span>');
    expect(html).not.toMatch(/class="[^"]*red/);
  });

  it("Robinhood: the merged freeze card folds its five keys; the mint/burn addresses say who can replace their code", () => {
    const html = renderHolderCards(cards('robinhood'), ONE_KEY);
    const five = html.slice(html.indexOf('Five single keys'), html.indexOf('</li>\n<li', html.indexOf('Five single keys')));
    expect(five).toContain('<details><summary>5 addresses</summary>');
    expect((five.match(/robinhoodchain\.blockscout\.com\/address\//g) ?? []).length).toBe(5);
    // The title says who can replace the contract's code; its line does not say it again.
    const contract = html.slice(html.indexOf('<li class="hcard'), html.indexOf('</li>', html.indexOf('<li class="hcard')));
    expect(contract).toContain('<p class="hcard-t">A contract whose code one key can replace</p>');
    expect(contract).not.toContain('code replaceable by');
  });

  it('a multisig whose code one key can replace says so on its line: its title names only the multisig', () => {
    const g = { address: '0x' + 'a'.repeat(40), kind: 'multisig', threshold: 3, delay_s: null, chain_ids: [4663], questions: ['create'], roles: ['MINTER_ROLE'], upgrader: { kind: 'eoa' } } as unknown as HolderGroup;
    const html = renderHolderCards(cardGroups([g]), ONE_KEY);
    expect(html).toContain('<p class="hcard-t">A multisig needing 3 signatures</p>');
    expect(html).toContain('MINTER_ROLE, contract, code replaceable by one key');
  });

  it('nothing read: one line', () => {
    expect(renderHolderCards([], {})).toBe('<p class="muted">Holders not read yet.</p>');
  });

  // Preview 4c6f7817: the two-column rule lost to the later one-column rule of the same weight.
  it('on a desktop the cards sit two by two: the rule outranks the one-column default', () => {
    const wide = PAGE_CSS.slice(PAGE_CSS.indexOf('@media (min-width: 1024px) {'), PAGE_CSS.indexOf('@media', PAGE_CSS.indexOf('@media (min-width: 1024px) {') + 1));
    expect(wide).toContain('ul.holder-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }');
    expect(PAGE_CSS).toContain('.holder-cards { display: grid; grid-template-columns: minmax(0, 1fr);');
  });
});
