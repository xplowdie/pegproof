/**
 * The x402 v2 payment gate in front of the paid `/api/v1/*` routes (paid-routes.ts). Every paid
 * route accepts the same price in USDC on Base (eip155:8453) or on Arbitrum One (eip155:42161),
 * paid to PAY_TO_ADDRESS and verified and settled by the Coinbase CDP facilitator.
 *
 * Lifecycle (Workers specifics):
 * - Only a request whose path Hono routes to a paid handler gets past `isPaidPath` (the paid
 *   patterns compiled as Hono compiles them: exact, case-sensitive); any other request, `/api/v1/`
 *   404s and `/API/V1/...` included, costs no facilitator call and no JWT. Only GET reaches the gate (paidMethodGuard), and every
 *   response on the paid surface carries open CORS with the payment headers exposed (paidCors).
 * - The v2 resource server must know which payment kinds the facilitator supports before it can
 *   quote a 402 (`GET {facilitator}/supported`). The gate starts that lookup from a request (one
 *   lookup in flight per isolate and configuration, shared by every request that needs it), keeps
 *   only the networks the answer actually lists for v2 `exact`, and builds the resource server,
 *   the HTTP server and the @x402/hono middleware once for that answer, kept as plain objects. The
 *   request that starts a lookup keeps it alive with waitUntil, and a request that waits for one
 *   races it against a timer of its own: a promise started by one request and awaited by another
 *   could otherwise hang in workerd when the first request ends.
 * - The middleware is built with `syncFacilitatorOnStart = false`, so @x402/hono starts no
 *   background initialisation: its background-init handler calls `process.exit(1)` when the
 *   facilitator lacks a network a route offers, which would abort the isolate.
 * - Both networks listed: kept SUPPORTED_TTL_MS. One network only: that one is quoted alone and the
 *   answer is re-checked after PARTIAL_TTL_MS. Neither: the gate is dropped (even a previous one)
 *   and the paid routes answer 503 with Retry-After (no terms, no data) until a retry after
 *   RETRY_BACKOFF_MS. A lookup that fails in transport or times out keeps the previous, validated
 *   gate (503 when there is none) until that retry.
 * - A stale gate keeps quoting while one shared refresh runs in the background (waitUntil); only a
 *   request with no gate at all waits for the refresh, at most the `/supported` timeout plus the
 *   refresh's own cost (currentGate).
 * - Facilitator failures are not payment refusals: a /verify that fails because of the facilitator
 *   (5xx, 429, not a verify answer, timeout, network error) is a retryable 502 with Retry-After,
 *   logged x402_error (CdpFacilitatorClient.verify); only a verify answer refusing the payment is a
 *   402. A settlement that throws after the handler is a retryable 502 too, logged
 *   x402_settle_failed (isSettlementThrown); the data is never served unpaid.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { paymentMiddlewareFromHTTPServer } from '@x402/hono';
import {
  HTTPFacilitatorClient,
  x402HTTPResourceServer,
  x402ResourceServer,
  type FacilitatorClient,
  type HTTPAdapter,
  type PaywallProvider,
  type RouteConfig,
  type RoutesConfig,
} from '@x402/core/server';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import {
  FacilitatorResponseError,
  VerifyError,
  getFacilitatorResponseError,
  type Network,
  type PaymentPayload,
  type PaymentRequirements,
  type SettleResponse,
  type SupportedResponse,
  type VerifyResponse,
} from '@x402/core/types';
import { convertToTokenAmount, parseMoney } from '@x402/core/utils';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { bazaarResourceServerExtension, declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { createAuthHeader, createCorrelationHeader, createFacilitatorConfig } from '@coinbase/x402';
import { isAddress } from 'viem';
import { DOCUMENTED_DECIMALS } from './render/format.js';
import type { Env } from './env.js';
import { errorJson } from './envelope.js';
import { renderLayout } from './render/layout.js';
import { TOKEN_PRICE, EVENTS_PRICE, INCIDENTS_PRICE, SNAPSHOT_PRICE } from './x402-prices.js';

/** The networks every paid route accepts, in the order the 402 lists them, and what the 402 quotes
 * on each: native USDC (6 decimals) and its EIP-712 domain, which the payer signs the EIP-3009
 * authorization against. The gate builds every `accepts` entry from this table (paidRoute), and
 * test/x402-v2.test.ts pins the addresses. They match @x402/evm's default-asset table. */
export const PAYMENT_NETWORKS = [
  {
    network: 'eip155:8453',
    name: 'Base',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    decimals: 6,
    eip712: { name: 'USD Coin', version: '2' },
  },
  {
    network: 'eip155:42161',
    name: 'Arbitrum One',
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    decimals: 6,
    eip712: { name: 'USD Coin', version: '2' },
  },
] as const satisfies ReadonlyArray<{
  network: Network;
  name: string;
  usdc: string;
  decimals: number;
  eip712: { name: string; version: string };
}>;

export type PaymentNetwork = (typeof PAYMENT_NETWORKS)[number];

/** How long one isolate trusts a `/supported` answer that lists every network in PAYMENT_NETWORKS. */
const SUPPORTED_TTL_MS = 60 * 60 * 1000;
/** How long it trusts one that lists only some of them (the others are not quoted meanwhile). */
const PARTIAL_TTL_MS = 5 * 60 * 1000;
/** How long after a failed or unusable lookup the next one is tried (paid routes answer 503 meanwhile). */
const RETRY_BACKOFF_MS = 30 * 1000;
/** Retry-After (seconds) on the 503 a paid route answers while the gate is unavailable. */
const RETRY_AFTER_S = '30';

/** The CDP facilitator's v2 route (`https://api.cdp.coinbase.com/platform/v2/x402`). */
const CDP_FACILITATOR_URL = createFacilitatorConfig().url;

/**
 * A /verify that failed because of the facilitator, not because of the payment: a 5xx or 429, an
 * answer that is not a verify result, a timeout, a network error. A FacilitatorResponseError, so
 * @x402/core passes it through instead of turning it into a 402 (x402HTTPResourceServer's
 * processHTTPRequest rethrows only that class; any other error becomes a 402 "verification failed"
 * carrying the error's message), and @x402/hono answers it with a 502, which publicResponse makes
 * generic and retryable.
 */
class FacilitatorUnavailableError extends FacilitatorResponseError {
  constructor(operation: string, cause: unknown) {
    super(`facilitator ${operation} unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'FacilitatorUnavailableError';
  }
}

/**
 * The CDP facilitator client, signing one CDP JWT per facilitator call, for that call's method and
 * path only. (@coinbase/x402's createAuthHeaders signs a JWT for /verify, /settle and /supported on
 * every call, so a paid request signed six.) Nothing is cached: each JWT is used once, at once.
 */
class CdpFacilitatorClient extends HTTPFacilitatorClient {
  private readonly keyId: string;
  private readonly keySecret: string;

  private readonly supportedTimeoutMs: number;

  constructor(keyId: string, keySecret: string, supportedTimeoutMs: number, facilitatorTimeoutMs: number) {
    // A createAuthHeaders is what makes HTTPFacilitatorClient ask for headers; the override below
    // produces them. timeoutMs bounds /verify and /settle (the library's default is 90 s).
    super({ url: CDP_FACILITATOR_URL, createAuthHeaders: async () => ({}), timeoutMs: facilitatorTimeoutMs });
    this.keyId = keyId;
    this.keySecret = keySecret;
    this.supportedTimeoutMs = supportedTimeoutMs;
  }

  /**
   * HTTPFacilitatorClient.verify, with its failures sorted (@x402/core 2.28.0):
   * - 200 with `isValid: false`: returned as is; the library answers 402 (a refused payment).
   * - non-2xx whose JSON carries `isValid` (VerifyError): a refusal when the status is a 4xx other
   *   than 429 (e.g. 400 invalid signature, insufficient funds, mismatched requirement), rethrown
   *   as is (the library answers 402); a 5xx or 429 is the facilitator failing.
   * - non-2xx with a non-JSON body or JSON without `isValid` (plain Error), a network error
   *   (fetch() rejects), a JWT that cannot be signed: the facilitator failing.
   * - 200 that is not JSON or not a verify result, a timeout (FacilitatorResponseError /
   *   FacilitatorTimeoutError): already passed through by the library, rethrown as is.
   * Every "facilitator failing" case becomes a FacilitatorUnavailableError: a retryable 502.
   */
  override async verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse> {
    try {
      return await super.verify(paymentPayload, paymentRequirements);
    } catch (error) {
      if (error instanceof VerifyError && error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 429) throw error;
      if (getFacilitatorResponseError(error)) throw error;
      throw new FacilitatorUnavailableError('verify', error);
    }
  }

  /** One `GET /supported`, aborted after `supportedTimeoutMs`. (HTTPFacilitatorClient's own waits
   * up to 90 s per attempt and retries a 429 with backoff, three times: too long for a lookup a
   * paid request may be waiting on.) Throws on anything but a 200 with a `kinds` list. */
  override async getSupported(): Promise<SupportedResponse> {
    const { headers } = await this.createAuthHeaders('supported');
    const res = await fetch(`${this.url}/supported`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json', ...headers },
      signal: AbortSignal.timeout(this.supportedTimeoutMs),
    });
    if (!res.ok) throw new Error(`facilitator /supported answered ${res.status}`);
    const body = (await res.json()) as SupportedResponse;
    if (!Array.isArray(body?.kinds)) throw new Error('facilitator /supported answered without a kinds list');
    return body;
  }

  override async createAuthHeaders(path: string): Promise<{ headers: Record<string, string> }> {
    const headers: Record<string, string> = { 'Correlation-Context': createCorrelationHeader() };
    const method = path === 'supported' ? 'GET' : path === 'verify' || path === 'settle' ? 'POST' : null;
    if (method) {
      const url = new URL(`${this.url}/${path}`);
      headers.Authorization = await createAuthHeader(this.keyId, this.keySecret, method, url.host, url.pathname);
    }
    return { headers };
  }
}

/** The facilitator as the resource server sees it: verify and settle go to CDP; `/supported` is
 * the answer the gate already fetched and checked, so initialising costs no second lookup. */
function withSupported(client: FacilitatorClient, supported: SupportedResponse): FacilitatorClient {
  return {
    verify: (payload, requirements) => client.verify(payload, requirements),
    settle: (payload, requirements) => client.settle(payload, requirements),
    getSupported: async () => supported,
  };
}

/** What a price is quoted as on each network: an explicit asset amount (not the "$0.002" string),
 * so the asset quoted is PAYMENT_NETWORKS', with its EIP-712 domain. The paid routes and the MCP
 * server's paid tools quote through this one function. */
export function paymentOptions(payTo: string, networks: readonly PaymentNetwork[], price: string) {
  return networks.map(({ network, usdc, decimals, eip712 }) => ({
    scheme: 'exact',
    price: { amount: convertToTokenAmount(parseMoney(price).amount, decimals), asset: usdc, extra: { ...eip712 } },
    network,
    payTo,
  }));
}

const LIMIT_PARAM = 'Page size, 1-100 (default 20); values above 100 are clamped, never rejected.';

/** One paid route: the same price on every network in PAYMENT_NETWORKS, plus its description and
 * its Bazaar discovery metadata (query parameters and what each one means). */
function paidRoute(
  payTo: string,
  networks: readonly PaymentNetwork[],
  price: string,
  description: string,
  queryParams: Record<string, { example?: string; description: string; required?: boolean }> = {}
): RouteConfig {
  const names = Object.keys(queryParams);
  // The example input lists only the parameters that have a meaningful example (an empty cursor
  // would be advertised as a value to send); the schema describes every parameter.
  const exampled = names.filter((n) => queryParams[n].example !== undefined);
  return {
    accepts: paymentOptions(payTo, networks, price),
    description,
    mimeType: 'application/json',
    extensions: declareDiscoveryExtension({
      input: Object.fromEntries(exampled.map((n) => [n, queryParams[n].example])),
      inputSchema: {
        properties: Object.fromEntries(names.map((n) => [n, { type: 'string', description: queryParams[n].description }])),
        required: names.filter((n) => queryParams[n].required),
      },
    }),
  };
}

/** The paid route table, quoting `networks`. x402 v2 compiles each pattern to an anchored regex in
 * which `:param` is one path segment (`[^/]+`, as in Hono's routes), so no path matches two of these
 * patterns and their order does not matter (test/paid-routes.test.ts checks both). No verb in the
 * patterns: only GET reaches the gate, paidMethodGuard answers every other method first. */
export function paidRoutes(payTo: string, networks: readonly PaymentNetwork[] = PAYMENT_NETWORKS): Record<string, RouteConfig> {
  return {
    '/api/v1/token/:param/events': paidRoute(
      payTo,
      networks,
      EVENTS_PRICE,
      `List the events that created or destroyed a Robinhood stock token's supply: every mint, burn, issue and redeem, newest first. Events carry block numbers, not times: Robinhood Chain makes about 9 blocks a second (36,000 blocks, about an hour). Amounts are raw units with ${DOCUMENTED_DECIMALS} decimals. Pass a ticker (NVDA) or a contract address on Robinhood Chain (4663); page through with the opaque cursor (keyset on block and log index). On-chain observations reconstructed from chain event logs, not financial advice.`,
      {
        limit: { example: '20', description: LIMIT_PARAM },
        cursor: { description: "Opaque pagination cursor from a previous page's data.next_cursor; omit (or leave empty) for the first page." },
      }
    ),
    '/api/v1/token/:param': paidRoute(
      payTo,
      networks,
      TOKEN_PRICE,
      `Get a Robinhood stock token's current on-chain state: total supply, treasury balance, multiplier, ledger coverage, open integrity flags and the look-alikes pegproof knows of. history is the hourly check of its supply against its full mint and burn history: status (match, mismatch or ledger-behind), diff, the block compared and when; null before the first check. events_24h and events_7d count the mints, burns, issues and redeems in the last 24 and 168 buckets of 36,000 blocks; Robinhood Chain makes about 9 blocks a second. Amounts are raw units with ${DOCUMENTED_DECIMALS} decimals. Pass a ticker (NVDA) or a contract address on Robinhood Chain (4663); for a known look-alike address, the answer names the token it imitates. On-chain observations reconstructed from chain event logs, not financial advice.`
    ),
    '/api/v1/incidents': paidRoute(
      payTo,
      networks,
      INCIDENTS_PRICE,
      'List integrity incidents across all of Robinhood\'s stock tokens, newest first: one call to monitor them all. An incident is a token whose supply or treasury balance diverged from its full mint/burn ledger, or a ledger rebaseline, with its type, status and block window. type=integrity (default), operational (collector errors) or all. token narrows it to one token (ticker or address); cursor takes the previous page\'s next_cursor, set only when the page is full. On-chain observations and reconciliation findings, not financial advice.',
      {
        limit: { example: '20', description: LIMIT_PARAM },
        type: {
          example: 'integrity',
          description:
            "Optional. 'integrity' (default: r0a_divergence, r0b_divergence, rebaseline), 'operational' (collector_error) or 'all'. Any other value is rejected with 400, never replaced by the default.",
        },
        token: { example: 'TSLA', description: 'Optional. One token: a ticker or a contract address.' },
        cursor: { example: '', description: "Optional. The previous page's next_cursor; omit for the first page." },
      }
    ),
    '/api/v1/snapshot/:param': paidRoute(
      payTo,
      networks,
      SNAPSHOT_PRICE,
      'Get a Robinhood stock token\'s state at a past block: total supply, treasury balance and multiplier from the newest confirmed snapshot at or before it. Use it to check a historical position, report or trade against what was on-chain then. Pass a ticker or contract address and block=<number>. On-chain observations reconstructed from chain event logs, not financial advice.',
      {
        block: {
          example: '64000000',
          description: 'Required. Non-negative integer block number in decimal digits; the snapshot returned is the newest one at or before it.',
          required: true,
        },
      }
    ),
  };
}

/** What a browser gets instead of the 402's JSON: a static page (nothing from the request is echoed)
 * pointing to /docs. Without it @x402/hono serves a placeholder that tells developers to install
 * its wallet UI. The payment terms stay in the PAYMENT-REQUIRED header either way. */
const browserPaywall: PaywallProvider = {
  generateHtml: () =>
    renderLayout(
      'pegproof — payment required',
      `<h1>Payment required</h1>
<p>This route is part of pegproof's paid API: it is paid per request through the x402 protocol, in USDC on Base or on Arbitrum One. The same facts are free on the site's pages.</p>
<p>Routes, prices and how to pay are in the <a href="/docs">API documentation</a>.</p>`,
      {}
    ),
};

/**
 * The HTTP server, with two changes to @x402/core 2.28.0's x402HTTPResourceServer:
 *
 * 1. `routes` answers `{}`. When the route table declares Bazaar extensions, @x402/hono validates
 *    every declaration with Ajv as the middleware is built. Ajv compiles its validators with
 *    `new Function`, which Workers refuse ("Code generation from strings disallowed"), so in the real
 *    bundle each build logged a failed compile and a warning per route. @x402/hono reads `routes` for
 *    that step only; the HTTP server itself works from its own copy of the table (`routesConfig`, the
 *    compiled routes), so the declarations still reach every 402, enriched by the Bazaar extension
 *    the gate registers itself.
 * 2. Its payment extraction (`extractPayment`, installed below) refuses a PAYMENT-SIGNATURE that
 *    cannot be a payment for what this gate quotes (paymentHeaderProblem): the library then sees no
 *    payment and answers the plain 402 with the terms, with no /verify. (The library's own
 *    extraction only decodes the header.)
 *
 * test/x402-v2.test.ts checks the behaviour (no code generated from strings, declarations present,
 * payments settled, local refusals before /verify, the library's extraction never called), and
 * test/x402-hono-routes.test.ts reads the pinned package sources: @x402/hono reads `routes` only in
 * that check, and @x402/core reads the payment header only in extractPayment, called once from
 * processHTTPRequest. (Replacing @x402/hono's middleware with our own over processHTTPRequest /
 * processSettlement would avoid both overrides, but means re-implementing its settlement and
 * cancellation flow; not worth it while these two are enough.)
 */
class WorkersHTTPResourceServer extends x402HTTPResourceServer {
  readonly quoted: Quoted;

  constructor(server: x402ResourceServer, routes: RoutesConfig, quoted: Quoted) {
    super(server, routes);
    this.quoted = quoted;
  }

  override get routes(): RoutesConfig {
    return {};
  }
}

/**
 * WorkersHTTPResourceServer's payment extraction, under the library's own method name: @x402/core
 * declares `extractPayment` private in its typings, so a TypeScript subclass cannot override it
 * directly; at run time it is an ordinary prototype method, called as `this.extractPayment(adapter)`
 * (pinned by test/x402-hono-routes.test.ts). Same contract as the original: the decoded payload, or
 * null for no (usable) payment.
 */
Object.defineProperty(WorkersHTTPResourceServer.prototype, 'extractPayment', {
  configurable: true,
  writable: true,
  value: function extractPayment(this: WorkersHTTPResourceServer, adapter: HTTPAdapter): PaymentPayload | null {
    const header = adapter.getHeader('payment-signature');
    if (!header || paymentHeaderProblem(header, this.quoted)) return null;
    return decodePaymentSignatureHeader(header);
  },
});

/** The library's own matcher over the paid route table (same class and patterns as the gate's HTTP
 * server; it never quotes, so its facilitator and payTo are placeholders that are never used). It
 * matches more than Hono routes (case-insensitively, on the percent-decoded path with `//` collapsed
 * and a trailing `/` dropped), so it is not what decides whether a request is paid (isPaidPath);
 * x402Gate only checks that it agrees, so a path the gate admits is one the library quotes. */
const LIBRARY_MATCHER = new x402HTTPResourceServer(
  new x402ResourceServer({
    verify: () => Promise.reject(new Error('matcher only')),
    settle: () => Promise.reject(new Error('matcher only')),
    getSupported: () => Promise.reject(new Error('matcher only')),
  }),
  paidRoutes('0x0000000000000000000000000000000000000000')
);

/** Whether the library would quote `path` (see LIBRARY_MATCHER). */
function libraryQuotes(path: string): boolean {
  let decodedPath = path;
  try {
    decodedPath = decodeURIComponent(path);
  } catch {
    // Same fallback as @x402/hono: match the raw path.
  }
  return LIBRARY_MATCHER.requiresPayment({ adapter: undefined as unknown as HTTPAdapter, path, decodedPath, method: 'GET' });
}

/** Every paid path starts with this, case-sensitively (isPaidPath's prefilter). */
const PAID_PREFIX = '/api/v1/';

/** The paid route table's patterns compiled as Hono compiles them for paidRoutesApp's routes: anchored,
 * case-sensitive, `:param` = one non-empty segment (`[^/]+`), no `//` collapsing, no trailing-slash
 * tolerance (Hono's default strict mode). */
const PAID_PATTERNS: readonly RegExp[] = Object.keys(paidRoutes('0x0000000000000000000000000000000000000000')).map(
  (pattern) => new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '[^/]+')}$`)
);

/**
 * Whether `path` (as Hono sees it, `c.req.path`) is a paid route: exactly the paths Hono routes to a
 * paid handler, no more and no fewer (test/paid-routes.test.ts checks both directions over path
 * shapes). `/API/V1/TOKEN/X`, `/api/v1//token/X` or `/api/v1/token/X/` reach no paid handler, so
 * they are not gated either: Hono answers them 404, with no terms and no facilitator call. Paths
 * outside `/api/v1/` skip the patterns entirely.
 */
export function isPaidPath(path: string): boolean {
  if (!path.startsWith(PAID_PREFIX)) return false;
  return PAID_PATTERNS.some((r) => r.test(path));
}

/** isPaidRequest's answers, one per request. */
const paidPathCache = new WeakMap<Context, boolean>();

/** isPaidPath for this request's path, computed once per request (the CORS wrapper, the method
 * guard, the log line and the gate all ask). */
export function isPaidRequest(c: Context): boolean {
  let paid = paidPathCache.get(c);
  if (paid === undefined) {
    paid = isPaidPath(c.req.path);
    paidPathCache.set(c, paid);
  }
  return paid;
}

/** What a gate quotes, for the local payment checks (paymentHeaderProblem): its networks, its payTo,
 * and every amount its route table charges on each network (routeAmounts). */
interface Quoted {
  networks: readonly PaymentNetwork[];
  payTo: string;
  amounts: ReadonlyMap<string, ReadonlySet<string>>;
}

/** A gate built for one `/supported` answer: the middleware, and what it quotes. */
interface BuiltGate {
  middleware: MiddlewareHandler;
  quoted: Quoted;
  /** The resource server behind the middleware, shared with the MCP server's paid tools. */
  server: x402ResourceServer;
}

/**
 * This isolate's gate for one configuration (`key`): the gate (null until a lookup succeeds, or
 * after one listed none of our networks), when it must be re-checked (`refreshAt`, also the end of
 * a failure backoff), and the lookup in flight, if any. Plain objects, see the header; the one
 * promise kept here (`inflight`) is shared on purpose and never awaited without a timer of the
 * awaiting request's own (currentGate).
 */
interface GateState {
  key: string;
  gate: BuiltGate | null;
  refreshAt: number;
  inflight: Promise<void> | null;
}

let state: GateState | null = null;

/** Configuration problems already logged by this isolate (configProblem), one line each. */
const loggedConfigProblems = new Set<string>();

/** One error line per isolate and configuration, whichever path met it first (paid route or MCP
 * tool): the operator learns why paid answers are refused without a line per request. */
function logConfigProblemOnce(env: Env, problem: string): void {
  const logKey = `${problem}\n${env.PAY_TO_ADDRESS}\n${env.CDP_API_KEY_ID}\n${env.CDP_API_KEY_SECRET}`;
  if (loggedConfigProblems.has(logKey)) return;
  loggedConfigProblems.add(logKey);
  console.error(`x402 gate: ${problem}; paid routes and MCP paid tools refused`);
}

/** The `/supported` fetch timeout (one attempt, see CdpFacilitatorClient.getSupported). */
const DEFAULT_SUPPORTED_TIMEOUT_MS = 5_000;
/** What a refresh costs on top of that fetch: signing its JWT before, initialize() after. A request
 * waiting on a cold-start lookup gives it the fetch timeout plus this, so a `/supported` answer that
 * arrives just inside its timeout still yields a gate (currentGate). */
const REFRESH_MARGIN_MS = 2_000;
/** The /verify and /settle timeout (HTTPFacilitatorClient's `timeoutMs`; its default is 90 s). A
 * timeout is a FacilitatorTimeoutError: a retryable 502, never a 402. */
const DEFAULT_FACILITATOR_TIMEOUT_MS = 30_000;
const timing = { supportedTimeoutMs: DEFAULT_SUPPORTED_TIMEOUT_MS, facilitatorTimeoutMs: DEFAULT_FACILITATOR_TIMEOUT_MS };

/** Test hook: forget the built gate, any backoff or lookup in flight, the logged problems, and
 * restore the default timeouts. */
export function __resetX402ForTest(): void {
  state = null;
  loggedConfigProblems.clear();
  timing.supportedTimeoutMs = DEFAULT_SUPPORTED_TIMEOUT_MS;
  timing.facilitatorTimeoutMs = DEFAULT_FACILITATOR_TIMEOUT_MS;
}

/** Test hook: shorter `/supported` or /verify-/settle timeouts (applies to gates built afterwards). */
export function __setX402TimingForTest(t: Partial<typeof timing>): void {
  Object.assign(timing, t);
}

/** Builds the gate for one `/supported` answer, or returns null when the answer lists v2 `exact` on
 * none of PAYMENT_NETWORKS. Throws on a transport error, a timeout or an unusable answer. */
async function buildGate(env: Env): Promise<BuiltGate | null> {
  // Both checked by x402Gate (configProblem).
  const client = new CdpFacilitatorClient(env.CDP_API_KEY_ID as string, env.CDP_API_KEY_SECRET as string, timing.supportedTimeoutMs, timing.facilitatorTimeoutMs);
  const supported = await client.getSupported();
  const networks = PAYMENT_NETWORKS.filter(({ network }) =>
    supported.kinds.some((k) => k.x402Version === 2 && k.scheme === 'exact' && k.network === network)
  );
  if (networks.length === 0) return null;

  const payTo = env.PAY_TO_ADDRESS as string; // checked by x402Gate
  const server = new x402ResourceServer(withSupported(client, supported)).registerExtension(bazaarResourceServerExtension);
  for (const { network } of networks) server.register(network, new ExactEvmScheme());
  const routes = paidRoutes(payTo, networks);
  const quoted: Quoted = { networks, payTo, amounts: routeAmounts(routes) };
  const httpServer = new WorkersHTTPResourceServer(server, routes, quoted);
  await httpServer.initialize();
  const middleware = paymentMiddlewareFromHTTPServer(httpServer, undefined, browserPaywall, false);
  return { middleware, quoted, server };
}

/** One `/supported` lookup for `st`, writing its outcome into `st`; never rejects. A valid answer
 * replaces the gate (or drops it when it lists none of our networks); a transport error or timeout
 * keeps the previous, validated gate. Either failure is retried after RETRY_BACKOFF_MS. */
async function refresh(st: GateState, env: Env): Promise<void> {
  let gate: BuiltGate | null;
  try {
    gate = await buildGate(env);
  } catch (error) {
    console.error(
      `x402 gate: facilitator /supported lookup failed; ${st.gate ? 'keeping the previous terms' : 'paid routes refused'}: ${error instanceof Error ? error.message : String(error)}`
    );
    st.refreshAt = Date.now() + RETRY_BACKOFF_MS;
    return;
  }
  st.gate = gate;
  if (!gate) {
    console.error('x402 gate: the facilitator lists no v2 exact payment on any network the gate offers; paid routes refused');
    st.refreshAt = Date.now() + RETRY_BACKOFF_MS;
    return;
  }
  const { networks } = gate.quoted;
  const full = networks.length === PAYMENT_NETWORKS.length;
  if (!full) {
    const missing = PAYMENT_NETWORKS.filter((n) => !networks.includes(n)).map((n) => n.name);
    console.warn(`x402 gate: the facilitator does not list ${missing.join(', ')}; quoting ${networks.map((n) => n.name).join(', ')} only`);
  }
  st.refreshAt = Date.now() + (full ? SUPPORTED_TTL_MS : PARTIAL_TTL_MS);
}

/** Keeps `task` alive after the response (Workers' waitUntil). Without an ExecutionContext (a
 * plain `app.fetch(req, env)`) the task simply runs on. */
function keepAlive(c: Context, task: Promise<void>): void {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // No ExecutionContext.
  }
}

/** Resolves when `task` does or after `ms`, whichever is first; the timer is this request's own. */
function settleWithin(task: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([task, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => clearTimeout(timer));
}

/**
 * The gate for this configuration (null: answer 503). Fresh: returned as is. Stale: returned as is
 * while one shared refresh runs in the background (waitUntil), so a slow facilitator never holds a
 * paid request. None yet (cold start, or dropped): the request waits for the shared refresh, at most
 * the `/supported` timeout plus REFRESH_MARGIN_MS (the refresh's JWT signing and initialize()), so
 * the timer of the waiting request never fires before a refresh whose fetch answered in time.
 * Inside a failure backoff nothing is looked up.
 */
async function currentGate(c: Context<{ Bindings: Env }>): Promise<BuiltGate | null> {
  const env = c.env;
  const key = [env.PAY_TO_ADDRESS, env.CDP_API_KEY_ID, env.CDP_API_KEY_SECRET].join('\n');
  if (state?.key !== key) state = { key, gate: null, refreshAt: 0, inflight: null };
  const st = state;
  if (Date.now() < st.refreshAt) return st.gate;
  if (!st.inflight) {
    st.inflight = refresh(st, env).finally(() => {
      st.inflight = null;
    });
  }
  keepAlive(c, st.inflight);
  if (st.gate) return st.gate;
  await settleWithin(st.inflight, timing.supportedTimeoutMs + REFRESH_MARGIN_MS);
  return st.gate;
}

/**
 * The gate's resource server, payTo and quoted networks, for the MCP server's paid tools
 * (mcp/payment.ts): the same facilitator, networks and payTo as the paid routes, from the same cached
 * `/supported` answer. Null while the gate cannot quote (configuration missing, facilitator down).
 */
export async function paymentContext(
  c: Context<{ Bindings: Env }>
): Promise<{ server: x402ResourceServer; payTo: string; networks: readonly PaymentNetwork[] } | null> {
  const problem = configProblem(c.env);
  if (problem) {
    logConfigProblemOnce(c.env, problem);
    return null;
  }
  const gate = await currentGate(c);
  return gate ? { server: gate.server, payTo: gate.quoted.payTo, networks: gate.quoted.networks } : null;
}

/** The 503 a paid route answers while the gate cannot quote (no terms, no data). */
function unavailable(retryAfter: string): Response {
  const res = errorJson('Paid routes are temporarily unavailable.', 503);
  res.headers.set('Retry-After', retryAfter);
  return res;
}

/** Why the gate cannot quote with this configuration, or null when it can. PAY_TO_ADDRESS must be a
 * 20-byte address that passes viem's strict check: mixed case must be its EIP-55 checksum (a typo
 * in a checksummed address is caught); all lowercase carries no checksum and is accepted, as EIP-55
 * and viem do. The CDP key is required: without one every facilitator call would go out
 * unauthenticated and be refused. */
function configProblem(env: Env): string | null {
  if (!isAddress(env.PAY_TO_ADDRESS ?? '', { strict: true })) return 'PAY_TO_ADDRESS is missing or not an EIP-55 address';
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) return 'CDP_API_KEY_ID or CDP_API_KEY_SECRET is missing';
  return null;
}

/** The headers a browser script may read on a paid-path response: the 402's terms, the paid 200's
 * receipt and the Retry-After of a 503 or 429. /docs states the same list. */
export const PAID_EXPOSED_HEADERS = 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After';

/** Request headers a browser may send to a paid route, as the preflight allows them: what the
 * official v2 client (@x402/fetch 2.28.0, wrapFetchWithPayment) sets on its paid retry,
 * PAYMENT-SIGNATURE and `Access-Control-Expose-Headers`, plus Content-Type and Accept. A fixed list,
 * never the requested headers echoed back. X-PAYMENT (v1) is not on it: v1 payments are not
 * accepted (docs.ts). */
const PREFLIGHT_ALLOWED_HEADERS = 'PAYMENT-SIGNATURE, Access-Control-Expose-Headers, Content-Type, Accept';

/** Whether `path` is under the paid surface for CORS purposes: a paid route, or anything else under
 * `/api/v1/` in any letter case (guard 400s and 404s included; open CORS on a 404 costs nothing). */
function isPaidSurface(c: Context): boolean {
  return /^\/api\/v1\//i.test(c.req.path) || isPaidRequest(c);
}

/**
 * Open CORS on every response on the paid surface, errors included: the kill switch's and the
 * guardian's 503s, paidSurfaceGuard's 400, the 405, the limiter's 429, the gate's 402s and 503s and
 * the paid 200. Registered first (index.ts), so it sees every one of them. Every response there is
 * built by this worker (never a fetch() passthrough), so its headers are mutable.
 */
export function paidCors(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (!isPaidSurface(c)) return;
    c.res.headers.set('Access-Control-Allow-Origin', '*');
    c.res.headers.set('Access-Control-Expose-Headers', PAID_EXPOSED_HEADERS);
  };
}

/** The methods a paid path answers: the `Allow` of both the preflight 204 and the 405. */
const ALLOW = 'GET, OPTIONS';

/**
 * Only GET is paid. Registered right after paidSurfaceGuard (index.ts), so it runs before the
 * cache, the guardian, the log line and the gate. On a paid path:
 * - OPTIONS (a CORS preflight, e.g. before a browser sends PAYMENT-SIGNATURE) is a 204 allowing GET
 *   and the payment header; it is never quoted and never reaches the facilitator. (X-PAYMENT, the v1
 *   header, is not allowed: v1 payments are not accepted, see docs.ts.)
 * - Any other method is a 405 with `Allow: GET, OPTIONS` (ALLOW). HEAD included: Hono answers HEAD
 *   from a GET route, so a paid HEAD would be verified and settled and then lose its body.
 */
export function paidMethodGuard(): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || !isPaidRequest(c)) return next();
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET',
          'Access-Control-Allow-Headers': PREFLIGHT_ALLOWED_HEADERS,
          'Access-Control-Max-Age': '86400',
          Allow: ALLOW,
        },
      });
    }
    const res = errorJson('Method not allowed: paid routes answer GET only.', 405);
    res.headers.set('Allow', ALLOW);
    return res;
  };
}

/**
 * Every amount `routes` charges, per network (asset base units, as each `accepts` entry quotes it),
 * for the local check (paymentHeaderProblem). Derived from the route table the gate quotes, so a
 * route or price added there is allowed with nothing else to edit. The exact per-route amount stays
 * the library's check (findMatchingRequirements), also before /verify.
 */
export function routeAmounts(routes: Record<string, RouteConfig>): Map<string, Set<string>> {
  const amounts = new Map<string, Set<string>>();
  for (const route of Object.values(routes)) {
    for (const option of [route.accepts].flat()) {
      const price = option.price;
      if (typeof price !== 'object' || price === null || !('amount' in price)) {
        throw new Error('x402 gate: every paid route quotes an explicit asset amount (paidRoute)');
      }
      let set = amounts.get(option.network);
      if (!set) amounts.set(option.network, (set = new Set()));
      set.add(price.amount);
    }
  }
  return amounts;
}

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : null);

/**
 * Why a PAYMENT-SIGNATURE cannot be a payment for what this gate quotes, or null when it might be.
 * @x402/core decodes the header and matches `accepted` against the route's terms before /verify,
 * but it treats an undecodable header as no payment, and an x402Version 1 payload is matched on
 * scheme and network only and sent to /verify. This refuses, without any facilitator call: anything
 * that is not base64 JSON of an object, x402Version other than 2, no `accepted` or `payload` object,
 * a scheme other than `exact`, a network not quoted now, an asset that is not that network's USDC,
 * another payTo, or an amount no paid route charges.
 */
function paymentHeaderProblem(header: string, quoted: Quoted): string | null {
  let p: any;
  try {
    p = decodePaymentSignatureHeader(header);
  } catch {
    return 'not base64 JSON';
  }
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return 'not a JSON object';
  if (p.x402Version !== 2) return `x402Version ${JSON.stringify(p.x402Version) ?? 'missing'}`;
  const a = p.accepted;
  if (typeof a !== 'object' || a === null) return 'no accepted object';
  if (typeof p.payload !== 'object' || p.payload === null) return 'no payload object';
  if (a.scheme !== 'exact') return 'scheme is not exact';
  const net = quoted.networks.find((n) => n.network === a.network);
  if (!net) return 'network not quoted';
  if (lower(a.asset) !== net.usdc.toLowerCase()) return `asset is not USDC on ${net.name}`;
  if (lower(a.payTo) !== quoted.payTo.toLowerCase()) return 'another payTo';
  if (typeof a.amount !== 'string' || !quoted.amounts.get(net.network)?.has(a.amount)) return 'an amount no paid route charges';
  return null;
}

/** The log event the gate decided for a request, when the response alone cannot tell it (index.ts's
 * log line asks x402LogEvent). */
const logEvents = new WeakMap<Context, string>();

/** The x402 log event the gate set for this request, if any (else index.ts derives it from the
 * response: status and payment headers). */
export function x402LogEvent(c: Context): string | undefined {
  return logEvents.get(c);
}

/** The public 402 `error` values; anything else the library or the facilitator put there is
 * logged and replaced (publicResponse). */
export const PAYMENT_REQUIRED = 'Payment required';
export const INVALID_PAYMENT = 'Invalid payment';
export const VERIFICATION_FAILED = 'Payment verification failed';
export const SETTLEMENT_FAILED = 'Settlement failed';

const NETWORK_IDS: ReadonlySet<string> = new Set(PAYMENT_NETWORKS.map((n) => n.network));

/**
 * The gate's answer with no facilitator text in it: the library copies the facilitator's refusal
 * reason or error message into the 402's PAYMENT-REQUIRED `error`, a failed settlement's
 * PAYMENT-RESPONSE (`errorReason`, `errorMessage`) and the 502 body. Each is replaced by a fixed
 * message and the original goes to the server log only. Paid 200s and handler responses pass as
 * they are.
 */
async function publicResponse(res: Response, refusedLocally: boolean): Promise<Response> {
  const termsHeader = res.headers.get('PAYMENT-REQUIRED');
  if (termsHeader) {
    const terms = decodePaymentRequiredHeader(termsHeader);
    const error = terms.error;
    const shown = refusedLocally
      ? INVALID_PAYMENT
      : error === undefined || error === PAYMENT_REQUIRED
        ? error
        : error === 'No matching payment requirements'
          ? INVALID_PAYMENT
          : VERIFICATION_FAILED;
    if (shown !== error) {
      if (!refusedLocally) console.warn(`x402 gate: payment refused: ${String(error)}`);
      res.headers.set('PAYMENT-REQUIRED', encodePaymentRequiredHeader({ ...terms, error: shown }));
    }
  }
  const receiptHeader = res.headers.get('PAYMENT-RESPONSE');
  if (receiptHeader) {
    const receipt = decodePaymentResponseHeader(receiptHeader);
    if (!receipt.success) {
      console.error(`x402 gate: settlement failed: ${String(receipt.errorReason)}: ${String(receipt.errorMessage)}`);
      res.headers.set('PAYMENT-RESPONSE', encodePaymentResponseHeader(publicFailedReceipt(receipt)));
    }
  }
  if (res.status === 502) {
    console.error(`x402 gate: facilitator error: ${await res.text()}`);
    return retryable502('The payment facilitator could not be reached; try again shortly.');
  }
  return res;
}

/** A generic 502 the client may retry after Retry-After: no terms, no receipt, no data. */
/** A failed settlement as a payer may see it: the fixed reason, and only a well-formed network,
 * transaction hash and payer, so the payer can reconcile without the facilitator's own wording. */
export function publicFailedReceipt(receipt: SettleResponse): SettleResponse {
  return {
    success: false,
    errorReason: SETTLEMENT_FAILED,
    network: (NETWORK_IDS.has(receipt.network) ? receipt.network : '') as Network,
    transaction: /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction ?? '') ? receipt.transaction : '',
    ...(isAddress(receipt.payer ?? '', { strict: false }) ? { payer: receipt.payer } : {}),
  };
}

/** A verified payment whose settlement threw: whether the money moved is unknown, so no new terms. */
export const SETTLEMENT_UNKNOWN = 'The payment could not be completed; try again shortly.';

function retryable502(message: string): Response {
  const res = errorJson(message, 502);
  res.headers.set('Retry-After', RETRY_AFTER_S);
  return res;
}

/**
 * Whether @x402/hono answered a verified payment whose settlement threw (an error other than
 * FacilitatorResponseError, after a handler status below 400): it then logs the error and answers a
 * bare `402 {}`, with neither the terms (PAYMENT-REQUIRED, on every other 402 it builds) nor a
 * receipt (PAYMENT-RESPONSE, on a settlement that failed normally). The data is not served either way.
 */
function isSettlementThrown(res: Response, paying: boolean): boolean {
  return paying && res.status === 402 && !res.headers.has('PAYMENT-REQUIRED') && !res.headers.has('PAYMENT-RESPONSE');
}

/** The payment gate, registered on '*' after the ETag middleware (index.ts). It fails closed (503,
 * no terms) on a bad configuration (configProblem): v2 would otherwise quote whatever
 * PAY_TO_ADDRESS holds, or call the facilitator without credentials. CORS: paidCors. */
export function x402Gate(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    if (!isPaidRequest(c)) return next();
    // Unreachable while isPaidPath is a subset of the library's matching (tested): a path admitted
    // here that the library does not quote would be passed to the handler unpaid. Fail closed.
    if (!libraryQuotes(c.req.path)) {
      console.error(`x402 gate: ${c.req.path} is a paid route the library does not quote; refused`);
      return errorJson('Internal Server Error', 500);
    }
    const problem = configProblem(c.env);
    if (problem) {
      logConfigProblemOnce(c.env, problem);
      return unavailable('600');
    }
    const gate = await currentGate(c);
    if (!gate) return unavailable(RETRY_AFTER_S);

    // A payment the facilitator would refuse anyway is refused before any /verify, by the HTTP
    // server's payment extraction (WorkersHTTPResourceServer): the library then sees no payment and
    // answers the plain 402 with the terms. The same check here only decides what the 402 says and
    // what is logged; the request itself is never rewritten.
    const header = c.req.header('PAYMENT-SIGNATURE');
    const refused = header === undefined ? null : paymentHeaderProblem(header, gate.quoted);
    if (refused) console.warn(`x402 gate: payment refused before /verify: ${refused}`);

    const answered = await gate.middleware(c, next);
    const res = answered instanceof Response ? answered : c.res;
    if (isSettlementThrown(res, header !== undefined)) {
      // Whether the money moved is unknown here; the data was not served. The client may retry.
      logEvents.set(c, 'x402_settle_failed');
      const failed = retryable502(SETTLEMENT_UNKNOWN);
      if (answered instanceof Response) return failed;
      c.res = failed;
      return;
    }
    const cleaned = await publicResponse(res, refused !== null);
    if (answered instanceof Response) return cleaned;
    if (cleaned !== res) c.res = cleaned;
  };
}
