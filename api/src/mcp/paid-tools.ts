/**
 * The data tools: each is one /api/v1/ route as a tool, answering exactly the route's body. Free while
 * payments are off (payments.ts); with PAYMENTS "1" each costs its route's price, and app.ts adds the
 * price to its description. Each answers exactly the
 * route's body. The route's own input checks run before any payment (paid-routes.ts *InputError), so
 * an input the route would refuse is answered with the route's message and never reaches the
 * facilitator.
 */
import { paidRoutes } from '../x402-gate.js';
import {
  eventsInputError,
  eventsRoute,
  incidentsInputError,
  incidentsRoute,
  snapshotInputError,
  snapshotRoute,
  tokenInputError,
  tokenRoute,
} from '../paid-routes.js';
import { EVENTS_PRICE, INCIDENTS_PRICE, SNAPSHOT_PRICE, TOKEN_PRICE } from '../x402-prices.js';
import type { Env } from '../env.js';
import { paidCall } from './payment.js';
import { paymentsOn } from '../payments.js';
import { errorResult, jsonResult, reasonOfStatus, type ToolDef, type ToolResult } from './protocol.js';

/** The routes' descriptions, one source for the wording; payTo does not change a description. */
const ROUTE_DESCRIPTIONS = Object.fromEntries(
  Object.entries(paidRoutes('0x0000000000000000000000000000000000000000')).map(([pattern, r]) => [pattern, r.description ?? ''])
);

/** The route's description, then which other tool answers the neighbouring question (Glama's
 * disambiguation score). The price sentence is app.ts's, only while payments are on. */
const describe = (pattern: string, use: string) => `${ROUTE_DESCRIPTIONS[pattern]} ${use}`;

/** A route answer as a tool result: its 200 body as the data, else its error message (never charged). */
async function fromRoute(res: Response, outcome: 'settled' | 'free' = 'settled'): Promise<ToolResult> {
  const body = (await res.json()) as { error?: string };
  return res.status === 200 ? jsonResult(body, outcome) : errorResult(body.error ?? `Request failed (${res.status}).`, reasonOfStatus(res.status));
}

async function inputMessage(res: Response): Promise<ToolResult> {
  return errorResult(((await res.json()) as { error?: string }).error ?? 'Invalid input.', reasonOfStatus(res.status));
}

/** The query a route reads, from the tool's arguments: only the keys given, as strings. */
function queryOf(args: Record<string, unknown>, keys: readonly string[]): URL {
  const url = new URL('https://pegproof.com/mcp');
  for (const k of keys) if (args[k] !== undefined && args[k] !== null) url.searchParams.set(k, String(args[k]));
  return url;
}

const tokenArg = (args: Record<string, unknown>) => (typeof args.token === 'string' ? args.token : args.token === undefined ? '' : String(args.token));

const TOKEN_PROP = { type: 'string', description: 'A ticker (NVDA) or a contract address (0x followed by 40 hex digits).' };
const LIMIT_PROP = {
  type: 'integer',
  minimum: 1,
  maximum: 100,
  description: 'Page size, 1-100 (default 20). Not refused when outside: above 100 is cut to 100, below 1 becomes 1, as on the HTTP routes.',
};

function paidTool(
  name: string,
  title: string,
  pattern: string,
  use: string,
  price: string,
  properties: Record<string, unknown>,
  required: string[],
  check: (args: Record<string, unknown>) => Response | null,
  serve: (env: Env, args: Record<string, unknown>) => Promise<Response>
): ToolDef {
  return {
    name,
    title,
    description: describe(pattern, use),
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    paid: true,
    price,
    async run(args, { env, c, meta }) {
      const refused = check(args);
      if (refused) return inputMessage(refused);
      if (!paymentsOn(env)) return fromRoute(await serve(env, args), 'free');
      return paidCall(c, name, price, meta, async () => fromRoute(await serve(env, args)));
    },
  };
}

export const PAID_TOOLS: readonly ToolDef[] = [
  paidTool(
    'get_token_summary',
    "Get a token's current state",
    '/api/v1/token/:param',
    'To only tell a listed contract from a look-alike, check_address answers that alone.',
    TOKEN_PRICE,
    { token: TOKEN_PROP },
    ['token'],
    (args) => tokenInputError(tokenArg(args)),
    (env, args) => tokenRoute(env, tokenArg(args))
  ),
  paidTool(
    'list_token_events',
    "List a token's supply events",
    '/api/v1/token/:param/events',
    'For the current totals use get_token_summary; for the totals at a past block, get_token_snapshot.',
    EVENTS_PRICE,
    { token: TOKEN_PROP, limit: LIMIT_PROP, cursor: { type: 'string', description: "The previous page's data.next_cursor; omit for the first page." } },
    ['token'],
    (args) => eventsInputError(tokenArg(args), queryOf(args, ['cursor'])),
    (env, args) => eventsRoute(env, tokenArg(args), queryOf(args, ['limit', 'cursor']))
  ),
  paidTool(
    'list_incidents',
    'List integrity incidents',
    '/api/v1/incidents',
    "For a token's current figures, use get_token_summary.",
    INCIDENTS_PRICE,
    {
      token: { ...TOKEN_PROP, description: `Optional: one token. ${TOKEN_PROP.description}` },
      limit: LIMIT_PROP,
      type: { type: 'string', enum: ['integrity', 'operational', 'all'], description: 'integrity (default), operational or all.' },
      cursor: { type: 'string', description: "The previous page's data.next_cursor; omit for the first page." },
    },
    [],
    (args) => incidentsInputError(queryOf(args, ['type', 'cursor', 'token'])),
    (env, args) => incidentsRoute(env, queryOf(args, ['limit', 'type', 'cursor', 'token']))
  ),
  paidTool(
    'get_token_snapshot',
    "Get a token's state at a past block",
    '/api/v1/snapshot/:param',
    'For the current state, use get_token_summary.',
    SNAPSHOT_PRICE,
    { token: TOKEN_PROP, block: { type: 'integer', minimum: 0, description: 'A Robinhood Chain block number; the newest snapshot at or before it is returned.' } },
    ['token', 'block'],
    (args) => snapshotInputError(tokenArg(args), queryOf(args, ['block'])),
    (env, args) => snapshotRoute(env, tokenArg(args), queryOf(args, ['block']))
  ),
];
