import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { lookupAddress, LOOKUP_CHAINS_READ } from '../src/lookup.js';
import { resolveOtherIssuer } from '../src/resolve.js';
import { IMPOSTORS, OTHER_ISSUER_TOKENS } from '../src/registry.gen.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const TSLAX = '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0';
const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const NVDA_LOOK_ALIKE = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3';
const ONDO_BMNR_COPY = '0x05d8e73787acd02c70a9c43dd6f0443e3b8d3d77';
const UNKNOWN = '0x1111111111111111111111111111111111111111';

const get = (path: string, init?: RequestInit, e: typeof env = env) => app.fetch(new Request(`https://x${path}`, init), e);
const withoutStatus = (a: unknown) => JSON.stringify(a).replace(/"status":"official"/g, '');

describe('lookupAddress', () => {
  it("an xStocks token in upper case: one match per chain, from the issuer's published list", () => {
    const a = lookupAddress(TSLAX.toUpperCase().replace('0X', '0x'));
    expect(a.matches.map((m) => [m.issuer, m.chain_id, m.symbol, m.status, m.basis])).toEqual([
      ['xstocks', 1, 'TSLAx', 'issuer_list', 'published-list'],
      ['xstocks', 56, 'TSLAx', 'issuer_list', 'published-list'],
    ]);
    expect(a.matches[0]!.list.source).toBe('https://api.xstocks.fi/api/v2/public/assets');
    expect(a.matches[0]!.underlying).toBe('TSLA');
    expect(a.look_alike).toBeNull();
    expect(a.chains_read).toEqual(LOOKUP_CHAINS_READ);
  });

  it("every Ondo token on Robinhood Chain matches what resolveOtherIssuer (and /v1/address) says, once", () => {
    for (const t of OTHER_ISSUER_TOKENS) {
      const m = lookupAddress(t.address).matches.filter((x) => x.chain_id === 4663);
      const other = resolveOtherIssuer(t.address);
      expect(other?.kind).toBe('listed');
      expect(m.map((x) => [x.issuer, x.symbol, x.list.as_of])).toEqual([[t.issuer, t.ticker, t.as_of]]);
    }
  });

  it("a Robinhood registry token: status official, basis registry", () => {
    const a = lookupAddress(ADBE);
    expect(a.matches).toEqual([expect.objectContaining({ issuer: 'robinhood', chain_id: 4663, symbol: 'ADBE', status: 'official', basis: 'registry' })]);
  });

  it('a catalogued look-alike: no match, what it imitates', () => {
    const a = lookupAddress(NVDA_LOOK_ALIKE);
    expect(a.matches).toEqual([]);
    expect(a.look_alike).toMatchObject({ of_issuer: 'robinhood', of_symbol: 'NVDA' });
    expect(lookupAddress(ONDO_BMNR_COPY).look_alike).toMatchObject({ of_issuer: 'ondo', of_symbol: 'BMNRon' });
  });

  it('an address on no list: no match, a neutral note', () => {
    const a = lookupAddress(UNKNOWN);
    expect(a).toMatchObject({ matches: [], look_alike: null });
    expect(a.note).toMatch(/not on any/);
  });

  it('"official" appears only as a status value', () => {
    for (const addr of [TSLAX, ADBE, NVDA_LOOK_ALIKE, ONDO_BMNR_COPY, UNKNOWN, ...IMPOSTORS.slice(0, 5).map((i) => i.address)]) {
      expect(withoutStatus(lookupAddress(addr)), addr).not.toMatch(/official/i);
    }
  });
});

describe('GET /v1/lookup/{address}', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });
  afterEach(() => __resetGuardianForTest());

  it('answers JSON, cached for an hour, with no D1 statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get(`/v1/lookup/${TSLAX}`, undefined, { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(((await res.json()) as any).matches).toHaveLength(2);
    expect(counts.statements).toBe(0);
  });

  it('a malformed address is a 400 a browser can read', async () => {
    const res = await get('/v1/lookup/0x123');
    expect(res.status).toBe(400);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('OPTIONS is a 204 allowing GET; POST is a 405', async () => {
    expect((await get(`/v1/lookup/${TSLAX}`, { method: 'OPTIONS' })).status).toBe(204);
    const post = await get(`/v1/lookup/${TSLAX}`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
  });
});
