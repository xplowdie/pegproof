/**
 * `GET /v1/lookup/{address}`: every issuer list pegproof reads that includes one EVM address, one
 * match per chain, plus the look-alike catalogue. Free, no D1 (the lists are compiled in). It sits
 * beside `/v1/address`, which keeps its Robinhood-only contract unchanged.
 *
 * `status` is `official` only for a token in pegproof's registry of Robinhood's Stock Tokens (basis
 * `registry`); another issuer's token is `issuer_list` (basis `published-list`), as of its list copy.
 */
import { Hono } from 'hono';
import { getAddress } from 'viem';
import { ADDRESS_PARAM, CANONICAL_ORIGIN, INVALID_ADDRESS, ROBINHOOD_CHAIN_ID } from './address.js';
import type { Env } from './env.js';
import { readB20 } from './b20-read.js';
import { BASE_CHAIN_ID, coinbaseLookupMatches } from './pills/coinbase.js';
import { errorJson } from './envelope.js';
import { listedByAddress } from './issuer-lists.js';
import { ISSUER_LISTS_AS_OF, ISSUER_LISTS_SOURCES } from './issuer-lists.gen.js';
import type { IssuerId } from './pill-types.js';
import { entryForAddress, resolveOtherIssuer } from './resolve.js';
import { IMPOSTORS, REGISTRY_AS_OF } from './registry.gen.js';

/** Chains whose issuer lists are read (Base joins with Coinbase's list, behind the B20 switch). */
export const LOOKUP_CHAINS_READ: readonly number[] = [1, 56, ROBINHOOD_CHAIN_ID];

export const ISSUER_NAMES: Record<IssuerId, string> = {
  robinhood: 'Robinhood',
  coinbase: 'Coinbase',
  ondo: 'Ondo Global Markets',
  xstocks: 'xStocks',
  bstocks: 'bStocks',
};

export interface LookupMatch {
  issuer: IssuerId;
  issuer_name: string;
  chain_id: number;
  symbol: string;
  name: string;
  status: 'official' | 'issuer_list';
  basis: 'registry' | 'published-list';
  list: { source: string; as_of: string };
  underlying: string | null;
  page: string | null;
}

export interface LookupAnswer {
  address: string;
  matches: LookupMatch[];
  look_alike: { of_issuer: IssuerId; of_symbol: string; of_address: string } | null;
  chains_read: number[];
  note: string;
}

export const LOOKUP_MATCH_NOTE =
  "each match is a list that includes this address, on one chain: basis registry is pegproof's registry of Robinhood's Stock Tokens, checked on-chain; basis published-list is the issuer's own published list, as copied on list.as_of. pegproof checks supply only where its pages say so.";
export const LOOKUP_LOOK_ALIKE_NOTE =
  "this address is not on any list pegproof reads; it is in pegproof's look-alike catalogue as a copy of the token named in look_alike.";
export const LOOKUP_CATALOGUED_NOTE =
  "this address is not on any list pegproof reads; it uses a tracked ticker or name and is in pegproof's look-alike catalogue, but it has not been classified.";
export const LOOKUP_UNKNOWN_NOTE =
  "this address is not on any list pegproof reads (chains_read) and not in its look-alike catalogue; it says nothing else about the contract.";

const impostorByAddress = new Map(IMPOSTORS.map((i) => [i.address.toLowerCase(), i]));

export function lookupAddress(address: string, extra: readonly LookupMatch[] = [], chainsRead: readonly number[] = LOOKUP_CHAINS_READ): LookupAnswer {
  const lower = address.toLowerCase();
  const matches: LookupMatch[] = [];

  const entry = entryForAddress(lower);
  if (entry) {
    matches.push({
      issuer: 'robinhood', issuer_name: ISSUER_NAMES.robinhood, chain_id: ROBINHOOD_CHAIN_ID, symbol: entry.ticker, name: entry.name,
      status: 'official', basis: 'registry', list: { source: `${CANONICAL_ORIGIN}/registry.json`, as_of: REGISTRY_AS_OF },
      underlying: entry.ticker, page: `${CANONICAL_ORIGIN}/t/${entry.ticker}`,
    });
  }
  const other = resolveOtherIssuer(lower);
  if (other?.kind === 'listed') {
    const t = other.token;
    matches.push({
      issuer: t.issuer as IssuerId, issuer_name: t.issuer_name, chain_id: ROBINHOOD_CHAIN_ID, symbol: t.ticker, name: t.name,
      status: 'issuer_list', basis: 'published-list', list: { source: t.source, as_of: t.as_of }, underlying: t.underlying, page: `${CANONICAL_ORIGIN}/t/${lower}`,
    });
  }
  const listed = listedByAddress(lower);
  if (listed) {
    // Robinhood Chain's Ondo tokens come from ondo.json above (the build keeps the two equal).
    for (const chain of listed.chain_ids.filter((c) => !(c === ROBINHOOD_CHAIN_ID && other?.kind === 'listed'))) {
      matches.push({
        issuer: listed.issuer, issuer_name: ISSUER_NAMES[listed.issuer], chain_id: chain, symbol: listed.symbol, name: listed.name,
        status: 'issuer_list', basis: 'published-list', list: { source: ISSUER_LISTS_SOURCES[listed.issuer], as_of: ISSUER_LISTS_AS_OF[listed.issuer] },
        underlying: listed.underlying, page: `${CANONICAL_ORIGIN}/t/${lower}`,
      });
    }
  }
  matches.push(...extra);

  let look_alike: LookupAnswer['look_alike'] = null;
  let note = matches.length > 0 ? LOOKUP_MATCH_NOTE : LOOKUP_UNKNOWN_NOTE;
  if (matches.length === 0) {
    const catalogued = impostorByAddress.get(lower);
    const imitated = catalogued?.classification === 'impostor' && catalogued.mimics ? entryForAddress(catalogued.mimics) : undefined;
    if (imitated) {
      look_alike = { of_issuer: 'robinhood', of_symbol: imitated.ticker, of_address: getAddress(imitated.address) };
      note = LOOKUP_LOOK_ALIKE_NOTE;
    } else if (other?.kind === 'look-alike') {
      look_alike = { of_issuer: other.copied.issuer as IssuerId, of_symbol: other.copied.ticker, of_address: getAddress(other.copied.address) };
      note = LOOKUP_LOOK_ALIKE_NOTE;
    } else if (catalogued) {
      note = LOOKUP_CATALOGUED_NOTE;
    }
  }
  return { address: getAddress(lower), matches, look_alike, chains_read: [...chainsRead], note };
}

/** The lookup with Coinbase's published list when B20_PUBLIC is on: Base joins chains_read only when
 * that list was read. Shared by GET /v1/lookup and the MCP tool list_address_issuers. Budget: 0
 * statements; +1 on the B20 database when B20_PUBLIC is on. */
export async function lookupWithCoinbase(env: Env, address: string): Promise<LookupAnswer> {
  const view = await readB20(env);
  const chains = view?.summary ? [...LOOKUP_CHAINS_READ, BASE_CHAIN_ID] : LOOKUP_CHAINS_READ;
  return lookupAddress(address, coinbaseLookupMatches(view, address), chains);
}

const CACHE_CONTROL = 'public, max-age=3600';

export const lookupApp = new Hono<{ Bindings: Env }>();

/** Budget: 0 statements; +1 on the B20 database when B20_PUBLIC is on (Coinbase's published list). */
lookupApp.get('/v1/lookup/:address', async (c) => {
  const param = c.req.param('address');
  if (!ADDRESS_PARAM.test(param)) {
    const res = errorJson(INVALID_ADDRESS, 400);
    res.headers.set('Access-Control-Allow-Origin', '*');
    return res;
  }
  return c.json(await lookupWithCoinbase(c.env, param), 200, { 'Cache-Control': CACHE_CONTROL });
});

lookupApp.options('/v1/lookup/:address', () =>
  new Response(null, {
    status: 204,
    headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400', Allow: 'GET' },
  })
);
lookupApp.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/v1/lookup/:address', () => {
  const res = errorJson('Method not allowed: the lookup answers GET only.', 405);
  res.headers.set('Allow', 'GET');
  res.headers.set('Access-Control-Allow-Origin', '*');
  return res;
});
