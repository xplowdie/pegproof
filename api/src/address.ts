/**
 * `GET /v1/address/{address}`: whether one Robinhood Chain address is in pegproof's registry, in its
 * look-alike catalogue, or in neither. Free, outside `/api/v1/` (the payment gate never matches it).
 * The status comes from the compiled registry alone; one D1 statement on a cache miss reads the
 * freshness of the daily comparison with Robinhood's list (0 on a Cache API hit, 0 on a 400).
 * /docs documents the schema; test/address.test.ts holds it stable.
 *
 * `status` is `official` | `look-alike` | `unknown`, and every one of them is a 200: `unknown` is an
 * answer, not a missing resource. Only a catalogue entry classified `impostor` whose imitated
 * registry token is established is a `look-alike`; any other catalogue entry is `unknown` with
 * `catalogued: true`. `page` and `source` always use the canonical origin, whatever host answered.
 *
 * Another issuer's token (registry/sources/other-issuers/) never answers `official`, which means
 * the registry, Robinhood's Stock Tokens: it stays `unknown` with an `issuer_list` saying whose
 * published contract list has it. A copy of such a token is a `look-alike` whose `imitates` carries
 * that `issuer`; a Robinhood look-alike's `imitates` has no `issuer`, so its answer is unchanged.
 */
import { Hono } from 'hono';
import { getAddress } from 'viem';
import type { Env } from './env.js';
import { errorJson } from './envelope.js';
import { entryForAddress, resolveOtherIssuer } from './resolve.js';
import { readListCheckFreshness, type ListCheckFreshness } from './reads.js';
import { DEFAULT_ORIGIN } from './render/format.js';
import { IMPOSTORS, REGISTRY_AS_OF, type ImpostorEntry } from './registry.gen.js';

/** Robinhood Chain, the chain every registry and look-alike address is on. */
export const ROBINHOOD_CHAIN_ID = 4663;

const CACHE_CONTROL = 'public, max-age=3600';

/** Exactly `0x` and 40 hex digits, any case; nothing trimmed (paid-routes.ts's CANONICAL_ADDRESS). */
export const ADDRESS_PARAM = /^0x[0-9a-fA-F]{40}$/;
export const INVALID_ADDRESS = 'Invalid address: expected 0x followed by 40 hex digits.';

/** The origin of `page` and `source`, so a caller on workers.dev gets the same URLs. */
export const CANONICAL_ORIGIN = DEFAULT_ORIGIN;

export const CATALOGUED_UNKNOWN_NOTE =
  "this address uses a tracked ticker or name and is in pegproof's look-alike catalogue, but it has not been classified; it is not in pegproof's registry.";

export const UNKNOWN_NOTE =
  "unknown means this address is not in pegproof's registry or its list of known look-alikes; it says nothing else about the contract.";

export const ISSUER_LIST_NOTE =
  "this address is not in pegproof's registry of Robinhood Stock Tokens; issuer_list names the other issuer whose own published contract list includes it, as of the date given. pegproof does not check that token's supply.";

const impostorByAddress = new Map<string, ImpostorEntry>(IMPOSTORS.map((i) => [i.address.toLowerCase(), i]));

interface Head {
  address: string; // EIP-55 checksummed
  chain_id: number;
}
interface Tail {
  registry_as_of: string;
  robinhood_list_checked: ListCheckFreshness | null;
  source: string;
}
export type OfficialAnswer = Head & { status: 'official'; ticker: string; name: string } & Tail & { page: string };
export type LookAlikeAnswer = Head & {
  status: 'look-alike';
  ticker: string;
  name: string;
  imitates: { ticker: string; address: string; issuer?: string };
} & Tail & { page: string };
export type IssuerListAnswer = Head & {
  status: 'unknown';
  catalogued: false;
  ticker: null;
  name: null;
  issuer_list: { issuer: string; ticker: string; name: string; source: string; as_of: string };
} & Tail & { page: string; note: string };
export type CataloguedUnknownAnswer = Head & { status: 'unknown'; catalogued: true; ticker: string; name: string } & Tail & {
  page: string;
  note: string;
};
export type UnknownAnswer = Head & { status: 'unknown'; catalogued: false; ticker: null; name: null } & Tail & { note: string };
export type AddressAnswer = OfficialAnswer | LookAlikeAnswer | CataloguedUnknownAnswer | IssuerListAnswer | UnknownAnswer;

/** The answer for a canonical `address`, with the list check's freshness as read (or null). Key
 * order is part of the schema. */
export function addressAnswer(address: string, listChecked: ListCheckFreshness | null): AddressAnswer {
  const lower = address.toLowerCase();
  const head = { address: getAddress(lower), chain_id: ROBINHOOD_CHAIN_ID };
  const page = `${CANONICAL_ORIGIN}/t/${lower}`;
  const tail = { registry_as_of: REGISTRY_AS_OF, robinhood_list_checked: listChecked, source: `${CANONICAL_ORIGIN}/registry.json` };

  const entry = entryForAddress(lower);
  if (entry) {
    return { ...head, status: 'official', ticker: entry.ticker, name: entry.name, ...tail, page };
  }

  const catalogued = impostorByAddress.get(lower);
  if (catalogued) {
    const imitated = catalogued.classification === 'impostor' && catalogued.mimics ? entryForAddress(catalogued.mimics) : undefined;
    if (imitated) {
      return {
        ...head,
        status: 'look-alike',
        ticker: catalogued.ticker,
        name: catalogued.name,
        imitates: { ticker: imitated.ticker, address: getAddress(imitated.address) },
        ...tail,
        page,
      };
    }
    return { ...head, status: 'unknown', catalogued: true, ticker: catalogued.ticker, name: catalogued.name, ...tail, page, note: CATALOGUED_UNKNOWN_NOTE };
  }

  const other = resolveOtherIssuer(lower);
  if (other?.kind === 'listed') {
    const listed = other.token;
    const issuer_list = { issuer: listed.issuer, ticker: listed.ticker, name: listed.name, source: listed.source, as_of: listed.as_of };
    return { ...head, status: 'unknown', catalogued: false, ticker: null, name: null, issuer_list, ...tail, page, note: ISSUER_LIST_NOTE };
  }
  if (other?.kind === 'look-alike') {
    const { copy, copied } = other;
    return {
      ...head,
      status: 'look-alike',
      ticker: copy.ticker,
      name: copy.name,
      imitates: { ticker: copied.ticker, address: getAddress(copied.address), issuer: copied.issuer },
      ...tail,
      page,
    };
  }

  return { ...head, status: 'unknown', catalogued: false, ticker: null, name: null, ...tail, note: UNKNOWN_NOTE };
}

export const addressApp = new Hono<{ Bindings: Env }>();

addressApp.get('/v1/address/:address', async (c) => {
  const param = c.req.param('address');
  if (!ADDRESS_PARAM.test(param)) {
    const res = errorJson(INVALID_ADDRESS, 400);
    // Open CORS on the error too, so a browser caller can read why (etag.ts covers 200s only).
    res.headers.set('Access-Control-Allow-Origin', '*');
    return res;
  }
  const listChecked = await readListCheckFreshness(c.env.DB);
  return c.json(addressAnswer(param, listChecked), 200, { 'Cache-Control': CACHE_CONTROL });
});

// GET only. Some directory probes also send a preflight or a POST: a 204 and a 405 tell them so,
// where a 404 reads as a missing route.
addressApp.options('/v1/address/:address', () =>
  new Response(null, {
    status: 204,
    headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400', Allow: 'GET' },
  })
);
addressApp.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/v1/address/:address', () => {
  const res = errorJson('Method not allowed: the address lookup answers GET only.', 405);
  res.headers.set('Allow', 'GET');
  res.headers.set('Access-Control-Allow-Origin', '*');
  return res;
});
