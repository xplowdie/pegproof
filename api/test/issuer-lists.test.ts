import { describe, it, expect } from 'vitest';
import { listedByAddress, listedTokens } from '../src/issuer-lists.js';
import { ISSUER_LISTS_AS_OF, ISSUER_LISTS_SOURCES } from '../src/issuer-lists.gen.js';
import { OTHER_ISSUER_TOKENS } from '../src/registry.gen.js';

const TSLAX = '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0';

describe('the compiled issuer lists', () => {
  it('finds a token by address in any case, with every chain it is listed on', () => {
    const t = listedByAddress(TSLAX.toUpperCase().replace('0X', '0x'));
    expect(t).toMatchObject({ issuer: 'xstocks', symbol: 'TSLAx', underlying: 'TSLA', underlying_isin: 'US88160R1014', chain_ids: [1, 56] });
  });

  it('parses once', () => {
    expect(listedTokens()).toBe(listedTokens());
  });

  it("Ondo's Robinhood Chain tokens are the ones /v1/address already answers for", () => {
    const fromList = listedTokens().filter((t) => t.issuer === 'ondo' && t.chain_ids.includes(4663)).map((t) => t.address).sort();
    const fromRegistry = OTHER_ISSUER_TOKENS.filter((t) => t.issuer === 'ondo').map((t) => t.address.toLowerCase()).sort();
    expect(fromList).toEqual(fromRegistry);
  });

  it('every list names its source page and copy date', () => {
    expect(ISSUER_LISTS_SOURCES.ondo).toBe('https://docs.ondo.finance/addresses');
    expect(ISSUER_LISTS_AS_OF.ondo).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(listedTokens().filter((t) => t.issuer === 'xstocks').length).toBeGreaterThanOrEqual(1_400);
  });
});
