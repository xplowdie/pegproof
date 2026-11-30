import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { getAddress } from 'viem';
import app from '../src/index.js';
import { __resetGuardianForTest, recordRowsRead, GUARDIAN_ROWS_PER_MINUTE } from '../src/guardian.js';
import { REGISTRY, IMPOSTORS, REGISTRY_AS_OF, OTHER_ISSUER_TOKENS, OTHER_ISSUER_LOOK_ALIKES } from '../src/registry.gen.js';
import { budgetDb, applySchema } from './helpers/d1-budget.js';

// GET /v1/address/{address}: a free, registry-only lookup (0 D1) for a partner labelling single
// tokens. Every answer for a well-formed address is a 200, `unknown` included.

// Many requests from one key: the per-IP limiter has a test of its own below.
const env = { ...rawEnv, PUBLIC_LIMITER: undefined };

const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const NVDA_LOOK_ALIKE = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3'; // classification impostor, mimics NVDA
const UNRESOLVED_LOOK_ALIKE = '0xCac17F2cD682F6986552e303A1cBc5C893C2bF5F'; // classification unknown, mimics null
const NVDA_ROBINHOOD_COIN = '0x72EAd0C700F07B645a8f91badd82be5C545b9D37'; // classification unknown: possibly a legacy Robinhood product
const NOT_LISTED = '0x1111111111111111111111111111111111111111';
const ONDO_NVDA = '0xf1b95ae4e7700b962714702ea53784dc8492a856'; // NVDAon, in Ondo's own list (registry/sources/other-issuers/ondo.json)
const ONDO_BMNR = '0x900f8970d2fae8060d06bb29234f629c837c3383'; // BMNRon, in Ondo's own list
const ONDO_BMNR_COPY = '0x05d8e73787acd02c70a9c43dd6f0443e3b8d3d77'; // same name and symbol as ONDO_BMNR, not in Ondo's list

/** The Cache API persists across tests in this isolate: evict before a request whose headers or
 * D1 count matter. */
async function fetchFresh(path: string, init?: RequestInit, e: typeof env = env): Promise<Response> {
  await caches.default.delete(`https://x${path}`);
  return app.fetch(new Request(`https://x${path}`, init), e);
}

async function json(path: string): Promise<{ res: Response; body: any }> {
  const res = await fetchFresh(path);
  return { res, body: await res.json() };
}

const CATALOGUED_UNKNOWN_NOTE =
  "this address uses a tracked ticker or name and is in pegproof's look-alike catalogue, but it has not been classified; it is not in pegproof's registry.";
const PLAIN_UNKNOWN_NOTE =
  "unknown means this address is not in pegproof's registry or its list of known look-alikes; it says nothing else about the contract.";
const ISSUER_LIST_NOTE =
  "this address is not in pegproof's registry of Robinhood Stock Tokens; issuer_list names the other issuer whose own published contract list includes it, as of the date given. pegproof does not check that token's supply.";

/** robinhood_list_check's singleton row; no row at all when `row` is null. */
async function setListCheck(row: { last_ok_at: string | null; consecutive_failures: number } | null): Promise<void> {
  await env.DB.prepare('DELETE FROM robinhood_list_check').run();
  if (row) {
    await env.DB.prepare('INSERT INTO robinhood_list_check (id, last_check_day, consecutive_failures, last_ok_at) VALUES (1, ?, ?, ?)')
      .bind('2026-10-17', row.consecutive_failures, row.last_ok_at)
      .run();
  }
}

const FORBIDDEN_PROSE = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit/i;

describe('GET /v1/address/{address}', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
    await setListCheck(null);
  });
  afterEach(() => __resetGuardianForTest());

  it('fixtures are what the registry says they are', () => {
    expect(REGISTRY.some((e) => e.address === ADBE && e.ticker === 'ADBE')).toBe(true);
    expect(IMPOSTORS.find((i) => i.address === NVDA_LOOK_ALIKE)?.mimics).toBe(NVDA);
    expect(IMPOSTORS.find((i) => i.address === UNRESOLVED_LOOK_ALIKE)?.mimics).toBeNull();
    expect(IMPOSTORS.find((i) => i.address === NVDA_LOOK_ALIKE)?.classification).toBe('impostor');
    expect(IMPOSTORS.find((i) => i.address === UNRESOLVED_LOOK_ALIKE)?.classification).toBe('unknown');
    expect(IMPOSTORS.find((i) => i.address === NVDA_ROBINHOOD_COIN)?.classification).toBe('unknown');
    expect(REGISTRY_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(OTHER_ISSUER_TOKENS.find((t) => t.address === ONDO_NVDA)?.ticker).toBe('NVDAon');
    expect(OTHER_ISSUER_LOOK_ALIKES.find((l) => l.address === ONDO_BMNR_COPY)?.imitates).toBe(ONDO_BMNR);
  });

  it('a registry token: status official, registry ticker and name, its page', async () => {
    const { res, body } = await json(`/v1/address/${ADBE}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    const entry = REGISTRY.find((e) => e.address === ADBE)!;
    expect(body).toEqual({
      address: getAddress(ADBE),
      chain_id: 4663,
      status: 'official',
      ticker: 'ADBE',
      name: entry.name,
      registry_as_of: REGISTRY_AS_OF,
      robinhood_list_checked: null,
      source: 'https://pegproof.com/registry.json',
      page: `https://pegproof.com/t/${ADBE}`,
    });
    // Field order is part of the stable schema.
    expect(Object.keys(body)).toEqual(['address', 'chain_id', 'status', 'ticker', 'name', 'registry_as_of', 'robinhood_list_checked', 'source', 'page']);
  });

  it('a catalogued look-alike: status look-alike, the on-chain name and ticker, what it imitates', async () => {
    const { res, body } = await json(`/v1/address/${NVDA_LOOK_ALIKE}`);
    expect(res.status).toBe(200);
    const i = IMPOSTORS.find((x) => x.address === NVDA_LOOK_ALIKE)!;
    expect(body).toEqual({
      address: getAddress(NVDA_LOOK_ALIKE),
      chain_id: 4663,
      status: 'look-alike',
      ticker: i.ticker,
      name: i.name,
      imitates: { ticker: 'NVDA', address: getAddress(NVDA) },
      registry_as_of: REGISTRY_AS_OF,
      robinhood_list_checked: null,
      source: 'https://pegproof.com/registry.json',
      page: `https://pegproof.com/t/${NVDA_LOOK_ALIKE.toLowerCase()}`,
    });
    expect(Object.keys(body)).toEqual(['address', 'chain_id', 'status', 'ticker', 'name', 'imitates', 'registry_as_of', 'robinhood_list_checked', 'source', 'page']);
  });

  it('a catalogued but unclassified address (NVIDIA Robinhood Coin): unknown, catalogued, its on-chain ticker and name, a neutral note', async () => {
    const { res, body } = await json(`/v1/address/${NVDA_ROBINHOOD_COIN}`);
    expect(res.status).toBe(200);
    const i = IMPOSTORS.find((x) => x.address === NVDA_ROBINHOOD_COIN)!;
    expect(body).toEqual({
      address: getAddress(NVDA_ROBINHOOD_COIN),
      chain_id: 4663,
      status: 'unknown',
      catalogued: true,
      ticker: i.ticker,
      name: i.name,
      registry_as_of: REGISTRY_AS_OF,
      robinhood_list_checked: null,
      source: 'https://pegproof.com/registry.json',
      page: `https://pegproof.com/t/${NVDA_ROBINHOOD_COIN.toLowerCase()}`,
      note: CATALOGUED_UNKNOWN_NOTE,
    });
    expect(Object.keys(body)).toEqual([
      'address', 'chain_id', 'status', 'catalogued', 'ticker', 'name', 'registry_as_of', 'robinhood_list_checked', 'source', 'page', 'note',
    ]);
    expect('imitates' in body).toBe(false);
    expect('classification' in body).toBe(false);
  });

  it('the ANT copies of the 11-29 watch are catalogued, unclassified, under their own on-chain names', async () => {
    const copies = {
      '0x368F37937EB364f38F22712356F90e6c0b4A1037': 'Anthropic - Backpack Securities',
      '0x42022953f4BA264071C9De47d49A6C5cb4dA1e18': 'Anthropic',
      '0x35E1fD8Ae87675009A0E5F4beb7475BA6694EDe0': 'ANTHROP/C',
    };
    for (const [address, name] of Object.entries(copies)) {
      const { res, body } = await json(`/v1/address/${address}`);
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ address, status: 'unknown', catalogued: true, ticker: 'ANT', name, note: CATALOGUED_UNKNOWN_NOTE });
    }
  });

  it('only a catalogue entry classified impostor, with an established imitated token, is a look-alike', async () => {
    for (const i of IMPOSTORS) {
      const { body } = await json(`/v1/address/${i.address}`);
      if (i.classification === 'impostor') {
        expect(body.status, i.address).toBe('look-alike');
        expect(body.imitates, i.address).not.toBeNull();
      } else {
        expect(body.status, i.address).toBe('unknown');
        expect(body.catalogued, i.address).toBe(true);
        expect(body.ticker, i.address).toBe(i.ticker);
        expect(body.name, i.address).toBe(i.name);
        expect(body.note, i.address).toBe(CATALOGUED_UNKNOWN_NOTE);
      }
    }
    // The fixture that used to be answered look-alike with imitates: null is now unknown.
    expect((await json(`/v1/address/${UNRESOLVED_LOOK_ALIKE}`)).body.status).toBe('unknown');
  });

  it('another issuer\'s token (Ondo\'s NVDAon): unknown, not catalogued, null ticker and name, issuer_list, its page', async () => {
    const { res, body } = await json(`/v1/address/${ONDO_NVDA}`);
    expect(res.status).toBe(200);
    expect(body).toEqual({
      address: getAddress(ONDO_NVDA),
      chain_id: 4663,
      status: 'unknown',
      catalogued: false,
      ticker: null,
      name: null,
      issuer_list: {
        issuer: 'ondo',
        ticker: 'NVDAon',
        name: 'NVIDIA (Ondo Tokenized)',
        source: 'https://docs.ondo.finance/addresses',
        as_of: '2026-10-28',
      },
      registry_as_of: REGISTRY_AS_OF,
      robinhood_list_checked: null,
      source: 'https://pegproof.com/registry.json',
      page: `https://pegproof.com/t/${ONDO_NVDA}`,
      note: ISSUER_LIST_NOTE,
    });
    expect(Object.keys(body)).toEqual([
      'address', 'chain_id', 'status', 'catalogued', 'ticker', 'name', 'issuer_list', 'registry_as_of', 'robinhood_list_checked', 'source', 'page', 'note',
    ]);
  });

  it('every token another issuer lists answers unknown with issuer_list, never official', async () => {
    expect(OTHER_ISSUER_TOKENS.length).toBe(15);
    for (const t of OTHER_ISSUER_TOKENS) {
      const { body } = await json(`/v1/address/${t.address}`);
      expect(body.status, t.address).toBe('unknown');
      expect(body.catalogued, t.address).toBe(false);
      expect(body.issuer_list, t.address).toEqual({ issuer: t.issuer, ticker: t.ticker, name: t.name, source: t.source, as_of: t.as_of });
    }
  });

  it('a copy of another issuer\'s token: look-alike, its on-chain ticker and name, imitates with the issuer', async () => {
    const { res, body } = await json(`/v1/address/${ONDO_BMNR_COPY}`);
    expect(res.status).toBe(200);
    expect(body).toEqual({
      address: getAddress(ONDO_BMNR_COPY),
      chain_id: 4663,
      status: 'look-alike',
      ticker: 'BMNRon',
      name: 'BitMine Immersion Technologies (Ondo Tokenized)',
      imitates: { ticker: 'BMNRon', address: getAddress(ONDO_BMNR), issuer: 'ondo' },
      registry_as_of: REGISTRY_AS_OF,
      robinhood_list_checked: null,
      source: 'https://pegproof.com/registry.json',
      page: `https://pegproof.com/t/${ONDO_BMNR_COPY}`,
    });
    expect(Object.keys(body)).toEqual(['address', 'chain_id', 'status', 'ticker', 'name', 'imitates', 'registry_as_of', 'robinhood_list_checked', 'source', 'page']);
  });

  it('a Robinhood look-alike\'s imitates has no issuer, and no other answer has issuer_list', async () => {
    for (const addr of [ADBE, NVDA_LOOK_ALIKE, UNRESOLVED_LOOK_ALIKE, NVDA_ROBINHOOD_COIN, NOT_LISTED]) {
      const { body } = await json(`/v1/address/${addr}`);
      expect('issuer_list' in body, addr).toBe(false);
      if (body.imitates) expect(Object.keys(body.imitates), addr).toEqual(['ticker', 'address']);
    }
  });

  it('every registry token answers official', async () => {
    for (const e of REGISTRY.slice(0, 20)) {
      const { body } = await json(`/v1/address/${e.address}`);
      expect(body.status, e.address).toBe('official');
      expect(body.ticker, e.address).toBe(e.ticker);
    }
  });

  it('an address in neither list: 200 unknown, null ticker and name, a neutral note, no page', async () => {
    const { res, body } = await json(`/v1/address/${NOT_LISTED}`);
    expect(res.status).toBe(200);
    expect(body).toEqual({
      address: getAddress(NOT_LISTED),
      chain_id: 4663,
      status: 'unknown',
      catalogued: false,
      ticker: null,
      name: null,
      registry_as_of: REGISTRY_AS_OF,
      robinhood_list_checked: null,
      source: 'https://pegproof.com/registry.json',
      note: PLAIN_UNKNOWN_NOTE,
    });
    expect(Object.keys(body)).toEqual(['address', 'chain_id', 'status', 'catalogued', 'ticker', 'name', 'registry_as_of', 'robinhood_list_checked', 'source', 'note']);
  });

  it('page and source use the canonical origin, whatever host the request came in on', async () => {
    for (const host of ['https://pegproof-api.example.workers.dev', 'http://localhost:8787']) {
      for (const addr of [ADBE, NVDA_LOOK_ALIKE, NVDA_ROBINHOOD_COIN, NOT_LISTED]) {
        await caches.default.delete(`${host}/v1/address/${addr}`);
        const body = await (await app.fetch(new Request(`${host}/v1/address/${addr}`), env)).json<any>();
        expect(body.source, host).toBe('https://pegproof.com/registry.json');
        if ('page' in body) expect(body.page, host).toBe(`https://pegproof.com/t/${addr.toLowerCase()}`);
        expect(JSON.stringify(body)).not.toContain(new URL(host).host);
      }
    }
  });

  it('robinhood_list_checked: the last successful comparison with Robinhood\'s list and the failures since', async () => {
    await setListCheck({ last_ok_at: '2026-10-17T00:05:12.345Z', consecutive_failures: 0 });
    for (const addr of [ADBE, NVDA_LOOK_ALIKE, NVDA_ROBINHOOD_COIN, NOT_LISTED]) {
      const { res, body } = await json(`/v1/address/${addr}`);
      expect(res.status).toBe(200);
      expect(body.robinhood_list_checked, addr).toEqual({ at: '2026-10-17T00:05:12.345Z', consecutive_failures: 0 });
      expect(Object.keys(body.robinhood_list_checked)).toEqual(['at', 'consecutive_failures']);
    }
    await setListCheck({ last_ok_at: '2026-10-15T00:05:00.000Z', consecutive_failures: 2 });
    expect((await json(`/v1/address/${ADBE}`)).body.robinhood_list_checked).toEqual({ at: '2026-10-15T00:05:00.000Z', consecutive_failures: 2 });
    // Checks have run but none has succeeded yet.
    await setListCheck({ last_ok_at: null, consecutive_failures: 3 });
    expect((await json(`/v1/address/${ADBE}`)).body.robinhood_list_checked).toEqual({ at: null, consecutive_failures: 3 });
  });

  it('robinhood_list_checked is null when the table is empty or missing, and the answer is still a 200', async () => {
    await setListCheck(null);
    const empty = await json(`/v1/address/${ADBE}`);
    expect(empty.res.status).toBe(200);
    expect(empty.body.robinhood_list_checked).toBeNull();
    expect(empty.body.status).toBe('official');

    await env.DB.prepare('DROP TABLE robinhood_list_check').run();
    for (const addr of [ADBE, NVDA_LOOK_ALIKE, NVDA_ROBINHOOD_COIN, NOT_LISTED]) {
      const missing = await json(`/v1/address/${addr}`);
      expect(missing.res.status, addr).toBe(200);
      expect(missing.body.robinhood_list_checked, addr).toBeNull();
    }
    // beforeEach's applySchema recreates the table for the tests that follow.
  });

  it('input is case-insensitive: lower, upper and checksummed forms give the same body', async () => {
    for (const addr of [ADBE, NVDA_LOOK_ALIKE, NOT_LISTED]) {
      const lower = `0x${addr.slice(2).toLowerCase()}`;
      const upper = `0x${addr.slice(2).toUpperCase()}`;
      const bodies = await Promise.all([lower, upper, getAddress(addr)].map(async (a) => (await fetchFresh(`/v1/address/${a}`)).text()));
      expect(bodies[1]).toBe(bodies[0]);
      expect(bodies[2]).toBe(bodies[0]);
    }
    // A 0X prefix is not the address form the rest of the API accepts.
    expect((await fetchFresh(`/v1/address/0X${ADBE.slice(2)}`)).status).toBe(400);
  });

  it('anything but 0x + 40 hex digits is a 400 {error}, with open CORS and no D1 read', async () => {
    const bad = [
      'ADBE',
      '0x',
      ADBE.slice(0, 41),
      `${ADBE}0`,
      `${ADBE.slice(0, 41)}g`,
      `${ADBE}%0A`,
      `%20${ADBE}`,
      `${ADBE}%E2%80%A8`,
      '0x' + 'f'.repeat(64),
      encodeURIComponent('<script>'),
    ];
    for (const p of bad) {
      const { proxy, counts } = budgetDb(env.DB);
      const res = await fetchFresh(`/v1/address/${p}`, undefined, { ...env, DB: proxy });
      expect(res.status, p).toBe(400);
      expect(res.headers.get('Content-Type'), p).toMatch(/^application\/json/);
      expect(res.headers.get('Access-Control-Allow-Origin'), p).toBe('*');
      const body = await res.json<any>();
      expect(Object.keys(body), p).toEqual(['error']);
      expect(body.error, p).toBe('Invalid address: expected 0x followed by 40 hex digits.');
      expect(counts.statements, p).toBe(0);
    }
  });

  it('a 400 is never cached: the Cache API stores only 200s', async () => {
    await fetchFresh('/v1/address/nope');
    expect(await caches.default.match('https://x/v1/address/nope')).toBeUndefined();
  });

  it('costs 1 D1 statement (at most 1 row read) on a cache miss and 0 on a Cache API hit, for each status', async () => {
    await setListCheck({ last_ok_at: '2026-10-17T00:05:12.345Z', consecutive_failures: 0 });
    for (const addr of [ADBE, NVDA_LOOK_ALIKE, NVDA_ROBINHOOD_COIN, NOT_LISTED]) {
      const cold = budgetDb(env.DB);
      const res = await fetchFresh(`/v1/address/${addr}`, undefined, { ...env, DB: cold.proxy });
      expect(res.status).toBe(200);
      expect(cold.counts.statements).toBe(1);
      expect(cold.counts.rowsRead).toBeLessThanOrEqual(1);
      const warm = budgetDb(env.DB);
      const again = await app.fetch(new Request(`https://x/v1/address/${addr}`), { ...env, DB: warm.proxy });
      expect(again.status).toBe(200);
      expect(warm.counts.statements).toBe(0);
    }
  });

  it('Cache-Control public 1h, a stable ETag, a 304 on If-None-Match, open CORS', async () => {
    const r1 = await fetchFresh(`/v1/address/${ADBE}`);
    expect(r1.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(r1.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const etag = r1.headers.get('ETag');
    expect(etag).toMatch(/^W\/"/);
    const r2 = await fetchFresh(`/v1/address/${ADBE}`);
    expect(r2.headers.get('ETag')).toBe(etag);
    // From the cache, then fresh: both answer 304 to a matching validator.
    const cached = await app.fetch(new Request(`https://x/v1/address/${ADBE}`, { headers: { 'If-None-Match': etag! } }), env);
    expect(cached.status).toBe(304);
    const fresh = await fetchFresh(`/v1/address/${ADBE}`, { headers: { 'If-None-Match': etag! } });
    expect(fresh.status).toBe(304);
    expect(fresh.headers.get('Access-Control-Allow-Origin')).toBe('*');
    // Different statuses, different bodies, different validators.
    const other = await fetchFresh(`/v1/address/${NOT_LISTED}`);
    expect(other.headers.get('ETag')).not.toBe(etag);
  });

  it('the guardian and the kill switch apply as on every free route; a cache hit survives the guardian', async () => {
    const off = await fetchFresh(`/v1/address/${ADBE}`, undefined, { ...env, PUBLIC_ENABLED: '0' });
    expect(off.status).toBe(503);
    await fetchFresh(`/v1/address/${ADBE}`); // warm
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE + 1);
    const hit = await app.fetch(new Request(`https://x/v1/address/${ADBE}`), env);
    expect(hit.status).toBe(200);
    const miss = await fetchFresh(`/v1/address/${NOT_LISTED}`);
    expect(miss.status).toBe(503);
  });

  it('counts against the per-IP limiter under the plain IP key, like the other free routes', async () => {
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
    const res = await fetchFresh(`/v1/address/${ADBE}`, { headers: { 'cf-connecting-ip': '203.0.113.9' } }, { ...env, PUBLIC_LIMITER: limiter as never });
    expect(res.status).toBe(429);
    expect(keys).toEqual(['203.0.113.9']);
  });

  it('is free and outside the paid surface: no 402, no payment headers; /api/v1/address is not a route', async () => {
    const res = await fetchFresh(`/v1/address/${ADBE}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    const paid = await app.fetch(new Request(`https://x/api/v1/address/${ADBE}`), env);
    expect(paid.status).toBe(404);
    expect(paid.headers.get('PAYMENT-REQUIRED')).toBeNull();
    // The paid-surface guard still refuses an unsafe /api/v1/ path; the free route's 400 is its own.
    const guarded = await app.fetch(new Request(`https://x/api/v1/token/${ADBE}%0A`), env);
    expect(guarded.status).toBe(400);
    // Only GET (and HEAD, which Hono maps to GET) answers; another method is a 405, like the paid routes.
    const post = await app.fetch(new Request(`https://x/v1/address/${ADBE}`, { method: 'POST' }), env);
    expect(post.status).toBe(405);
  });

  it('serves no forbidden vocabulary: "official" appears only as the status value', async () => {
    for (const addr of [ADBE, NVDA_LOOK_ALIKE, UNRESOLVED_LOOK_ALIKE, NVDA_ROBINHOOD_COIN, NOT_LISTED, ONDO_NVDA, ONDO_BMNR_COPY]) {
      const body = await (await fetchFresh(`/v1/address/${addr}`)).json<any>();
      // Catalogued names come from the chain, and listed names from the issuer, not from pegproof;
      // everything pegproof writes is checked.
      const issuerList = body.issuer_list ? { ...body.issuer_list, name: undefined, ticker: undefined } : undefined;
      const ours = { ...body, name: undefined, ticker: undefined, status: undefined, issuer_list: issuerList };
      expect(JSON.stringify(ours), addr).not.toMatch(FORBIDDEN_PROSE);
      expect(['official', 'look-alike', 'unknown']).toContain(body.status);
    }
    const bad = await (await fetchFresh('/v1/address/nope')).text();
    expect(bad).not.toMatch(FORBIDDEN_PROSE);
  });
});

describe('/docs documents GET /v1/address/{address}', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('in the free-routes table with its real Cache-Control, an example per status and the bulk-labelling advice', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    const row = html.match(/<code>GET \/v1\/address\/\{address\}<\/code><\/td><td>(\d+)s/);
    expect(row).toBeTruthy();
    const res = await fetchFresh(`/v1/address/${ADBE}`);
    expect(res.headers.get('Cache-Control')).toBe(`public, max-age=${row![1]}`);
    const section = html.slice(html.indexOf('Address lookup (free)</h2>'));
    expect(section).toContain('&quot;status&quot;: &quot;official&quot;');
    expect(section).toContain('&quot;status&quot;: &quot;look-alike&quot;');
    expect(section).toContain('&quot;status&quot;: &quot;unknown&quot;');
    expect(section).toContain('&quot;catalogued&quot;: true');
    expect(section).toContain('&quot;catalogued&quot;: false');
    expect(section).toContain('<code>robinhood_list_checked</code>');
    expect(section).toContain('date the registry data was last rebuilt');
    expect(section).toContain('cache <a href="/registry.json"><code>/registry.json</code></a> and check membership locally');
  });

  it('the examples on /docs are the bodies the route serves', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const examples = [...html.matchAll(/<pre class="address-example"><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => JSON.parse(unescape(m[1])));
    expect(examples.map((e) => e.status)).toEqual(['official', 'look-alike', 'unknown', 'unknown', 'unknown', 'look-alike']);
    expect(examples.map((e) => e.catalogued)).toEqual([undefined, undefined, true, false, false, undefined]);
    expect(examples[4].issuer_list?.issuer).toBe('ondo');
    expect(examples[5].imitates?.issuer).toBe('ondo');
    expect(examples[2].address).toBe(NVDA_ROBINHOOD_COIN);
    // Every example shows the same sample list check; with that row in D1 the route serves the examples verbatim.
    const sample = examples[0].robinhood_list_checked;
    expect(sample).toEqual({ at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/), consecutive_failures: 0 });
    await setListCheck({ last_ok_at: sample.at, consecutive_failures: sample.consecutive_failures });
    for (const ex of examples) {
      const res = await fetchFresh(`/v1/address/${ex.address}`);
      expect(await res.json()).toEqual(ex);
    }
  });

  it('the /docs prose around the lookup never says "official" outside code', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    const prose = main.replace(/<pre[\s\S]*?<\/pre>/g, ' ').replace(/<code>[^<]*<\/code>/g, ' ').replace(/<[^>]+>/g, ' ');
    expect(prose).not.toMatch(/suspect|suspicious|official|fraud|scam|fake/i);
  });
});
