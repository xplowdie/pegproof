/**
 * The x402 v2 gate end to end through the real app, with the CDP facilitator mocked at the fetch()
 * boundary (test/helpers/x402.ts): what a 402 offers (USDC on Base and on Arbitrum One, the same
 * price, the same payTo), that a valid payment on either network reaches the handler and comes
 * back with a receipt, and that every mismatched or refused payment is a 402 that reads no D1.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createExecutionContext, env as rawEnv, waitOnExecutionContext } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import { GUARDIAN_ROWS_PER_MINUTE, __resetGuardianForTest, recordRowsRead } from '../src/guardian.js';
import { PAYMENT_NETWORKS, __resetX402ForTest, __setX402TimingForTest, paidRoutes, routeAmounts } from '../src/x402-gate.js';
import app from '../src/index.js';
import { x402HTTPResourceServer } from '@x402/core/server';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload } from '@x402/core/types';
import {
  ARBITRUM,
  ARBITRUM_USDC,
  BASE,
  BASE_USDC,
  PAYER,
  facilitatorCalls,
  facilitatorState,
  hangUntilAborted,
  mockSettle,
  mockVerify,
  paymentPayload,
  paymentRequiredOf,
  releaseSupported,
  resetFacilitatorMock,
  throwawayCdpKey,
} from './helpers/x402.js';

const PAY_TO = '0x000000000000000000000000000000000000dEaD';
/** @x402/core's own header encoding; the malformed cases below feed it values that are no payment. */
const encodePayment = (value: unknown) => encodePaymentSignatureHeader(value as PaymentPayload);
// No PUBLIC_LIMITER here: the binding from wrangler.jsonc would count every request of this file
// against one 'unknown' client; the limiter tests pass a stub of their own.
const env = { ...rawEnv, PAY_TO_ADDRESS: PAY_TO, PUBLIC_LIMITER: undefined };
const ADBE_ADDRESS = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const TX = '0x' + '5e'.repeat(32);

async function seedAdbe(db: D1Database): Promise<void> {
  await db
    .prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')"
    )
    .bind(ADBE_ADDRESS)
    .run();
  await db
    .prepare(
      `INSERT INTO public_token_summary
         (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
          ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d,
          flags, updated_at)
       VALUES (1, 'ADBE', ?, 64000000, '2026-09-20T00:00:00.000Z', '1000000000000000000000',
               '500000000000000000000', '1000000000000000000', 64000000, 'complete', 'complete', 3, 10,
               '[]', '2026-09-20T00:00:00.000Z')`
    )
    .bind(ADBE_ADDRESS)
    .run();
}

const ROUTES: Array<[path: string, amount: string]> = [
  ['/api/v1/token/ADBE', '2000'],
  ['/api/v1/token/ADBE/events?limit=10', '5000'],
  ['/api/v1/incidents?limit=10', '5000'],
  ['/api/v1/snapshot/ADBE?block=64000000', '10000'],
];

async function challenge(path: string, e: any = env) {
  const res = await app.fetch(new Request(`https://x${path}`), e);
  expect(res.status).toBe(402);
  return paymentRequiredOf(res);
}

function paidRequest(path: string, payload: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://x${path}`, { headers: { 'PAYMENT-SIGNATURE': encodePayment(payload), ...headers } });
}

function acceptOk(network: string) {
  mockVerify(() => ({ isValid: true, payer: PAYER }));
  mockSettle((body) => ({ success: true, transaction: TX, network: body.paymentRequirements.network, payer: PAYER }));
  return network;
}

const calls = (path: string) => facilitatorCalls.filter((c) => c.path === path);

beforeEach(async () => {
  __resetGuardianForTest();
  resetFacilitatorMock();
  await applySchema(env.DB);
  await seedAdbe(env.DB);
});
afterEach(() => {
  __resetGuardianForTest();
  resetFacilitatorMock();
  // Every test that reaches the gate builds or changes this isolate's gate state.
  __resetX402ForTest();
});

describe('the 402 offers USDC on Base and on Arbitrum One', () => {
  it.each(ROUTES)('%s: two accepts entries, same price and payTo, the right network ids and assets', async (path, amount) => {
    const terms = await challenge(path);
    expect(terms.x402Version).toBe(2);
    expect(terms.accepts).toHaveLength(2);
    const [base, arb] = terms.accepts;
    expect(base).toMatchObject({ scheme: 'exact', network: BASE, asset: BASE_USDC, amount });
    expect(arb).toMatchObject({ scheme: 'exact', network: ARBITRUM, asset: ARBITRUM_USDC, amount });
    for (const a of terms.accepts) {
      expect(a.payTo.toLowerCase()).toBe(PAY_TO.toLowerCase());
      // EIP-3009 domain of native USDC on both chains.
      expect(a.extra).toMatchObject({ name: 'USD Coin', version: '2' });
    }
    expect(terms.resource.url).toBe(`https://x${path}`);
    expect(terms.resource.mimeType).toBe('application/json');
    expect(terms.resource.description).toMatch(/not financial advice\.$/);
  });

  it('the 402 quotes exactly PAYMENT_NETWORKS: network, USDC address and EIP-712 domain, in order', async () => {
    const terms = await challenge('/api/v1/incidents');
    expect(terms.accepts.map((a: any) => [a.network, a.asset, a.extra])).toEqual(
      PAYMENT_NETWORKS.map((n) => [n.network, n.usdc, { name: n.eip712.name, version: n.eip712.version }])
    );
    expect(PAYMENT_NETWORKS.map((n) => n.usdc)).toEqual([BASE_USDC, ARBITRUM_USDC]);
  });

  it('the 402 body carries no data, and the terms are never cached', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
    expect(res.status).toBe(402);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.text();
    expect(body).not.toContain('total_supply');
    expect(body).not.toContain('"data"');
  });

  it('a browser gets a pegproof page pointing to /docs, with the terms still in the header', async () => {
    const res = await app.fetch(
      new Request('https://x/api/v1/token/ADBE', { headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' } }),
      env
    );
    expect(res.status).toBe(402);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    const html = await res.text();
    expect(html).toContain('href="/docs"');
    expect(html).toContain('USDC on Base or on Arbitrum One');
    expect(html).not.toContain('@x402/paywall');
    expect(html).not.toContain('total_supply');
    expect(paymentRequiredOf(res).accepts).toHaveLength(2);
  });

  it('Bazaar discovery: the query parameters each route takes, with their meaning', async () => {
    const events = await challenge('/api/v1/token/ADBE/events');
    const ev = events.extensions.bazaar;
    // Enriched per request by the registered Bazaar extension: method, route template, path params.
    expect(ev.info.input.method).toBe('GET');
    expect(ev.routeTemplate).toBe('/api/v1/token/:param/events');
    expect(ev.info.input.pathParams).toEqual({ param: 'ADBE' });
    // The example input omits cursor (an empty cursor is no example); the schema still describes it.
    expect(ev.info.input.queryParams).toEqual({ limit: '20' });
    expect(Object.keys(ev.schema.properties.input.properties.queryParams.properties).sort()).toEqual(['cursor', 'limit']);
    expect(ev.schema.properties.input.properties.queryParams.properties.limit.description).toMatch(/clamped, never rejected/);
    const snap = (await challenge('/api/v1/snapshot/ADBE?block=1')).extensions.bazaar;
    expect(snap.schema.properties.input.properties.queryParams.required).toEqual(['block']);
    const inc = (await challenge('/api/v1/incidents')).extensions.bazaar;
    expect(inc.schema.properties.input.properties.queryParams.properties.type.description).toMatch(/rejected with 400/);
  });
});

describe('only GET is paid; preflight and CORS', () => {
  const PAID_PATHS = ROUTES.map(([path]) => path);

  it.each(PAID_PATHS)('%s: OPTIONS (CORS preflight) is a 204 that allows GET and the payment header, never a 402', async (path) => {
    const res = await app.fetch(
      new Request(`https://x${path}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://example.org', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'payment-signature' },
      }),
      env
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET');
    const allowed = (res.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase().split(/\s*,\s*/);
    expect(allowed).toContain('payment-signature');
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(facilitatorCalls).toHaveLength(0);
  });

  it.each(['HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'])(
    '%s on a paid path: 405 with Allow: GET, OPTIONS before the gate (never verified, never settled, no D1)',
    async (method) => {
      __resetX402ForTest();
      const terms = await challenge('/api/v1/token/ADBE');
      facilitatorCalls.length = 0;
      const { proxy, counts } = budgetDb(env.DB);
      const init: RequestInit = { method, headers: { 'PAYMENT-SIGNATURE': encodePayment(paymentPayload(terms.accepts[0])) } };
      if (method !== 'HEAD') init.body = '{}';
      const res = await app.fetch(new Request('https://x/api/v1/token/ADBE', init), { ...env, DB: proxy });
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET, OPTIONS');
      expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
      if (method !== 'HEAD') expect(await res.json()).toEqual({ error: expect.any(String) }); // HEAD: no body
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
      expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
      expect(facilitatorCalls).toHaveLength(0);
      expect(counts.statements).toBe(0);
    }
  );

  it('a 402 is readable cross-origin: open CORS, the payment headers exposed', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE', { headers: { Origin: 'https://example.org' } }), env);
    expect(res.status).toBe(402);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const exposed = (res.headers.get('Access-Control-Expose-Headers') ?? '').toLowerCase().split(/\s*,\s*/);
    expect(exposed).toEqual(expect.arrayContaining(['payment-required', 'payment-response']));
  });

  // The exact preflight a browser sends before the official client's paid retry: @x402/fetch 2.28.0
  // (wrapFetchWithPayment) sets PAYMENT-SIGNATURE (encodePaymentSignatureHeader, v2) and
  // `Access-Control-Expose-Headers: PAYMENT-RESPONSE,X-PAYMENT-RESPONSE` on that request. Both are
  // non-safelisted request headers, so the browser lists them, lowercased and sorted.
  it('the preflight of the official @x402/fetch 2.28 client is allowed (payment-signature + access-control-expose-headers)', async () => {
    const res = await app.fetch(
      new Request('https://x/api/v1/token/ADBE', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://example.org',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'access-control-expose-headers,payment-signature',
        },
      }),
      env
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const allowed = (res.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase().split(/\s*,\s*/);
    for (const h of ['access-control-expose-headers', 'payment-signature']) expect(allowed).toContain(h);
    expect(res.headers.get('Allow')).toBe('GET, OPTIONS');
    expect(facilitatorCalls).toHaveLength(0);
  });

  it('the preflight allows a fixed list: a header the client never sends is not echoed back', async () => {
    const res = await app.fetch(
      new Request('https://x/api/v1/token/ADBE', {
        method: 'OPTIONS',
        headers: { Origin: 'https://example.org', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-evil, payment-signature' },
      }),
      env
    );
    expect(res.status).toBe(204);
    const allowed = (res.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase().split(/\s*,\s*/);
    expect(allowed).not.toContain('x-evil');
    expect(allowed).not.toContain('x-payment');
  });

  /** Every response on a paid path, errors included, is readable cross-origin with Retry-After. */
  function expectPaidCors(res: Response) {
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const exposed = (res.headers.get('Access-Control-Expose-Headers') ?? '').toLowerCase().split(/\s*,\s*/);
    expect(exposed).toEqual(expect.arrayContaining(['payment-required', 'payment-response', 'retry-after']));
  }

  it('kill switch 503 on a paid path: open CORS, Retry-After exposed', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, PUBLIC_ENABLED: '0' });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expectPaidCors(res);
  });

  it('guardian 503 on a paid path: open CORS, Retry-After exposed', async () => {
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE);
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expectPaidCors(res);
  });

  it('paidSurfaceGuard 400 on a paid path: open CORS', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/A%20B'), env);
    expect(res.status).toBe(400);
    expectPaidCors(res);
  });

  it('405 on a paid path: open CORS', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE', { method: 'POST', body: '{}' }), env);
    expect(res.status).toBe(405);
    expectPaidCors(res);
  });

  it('gate 503 (bad PAY_TO_ADDRESS, facilitator down): open CORS, Retry-After exposed, errorJson body', async () => {
    const bad = await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, PAY_TO_ADDRESS: 'nope' });
    expect(bad.status).toBe(503);
    expectPaidCors(bad);
    expect(await bad.json()).toEqual({ error: expect.any(String) });
    __resetX402ForTest();
    facilitatorState.supported = 'down';
    const down = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
    expect(down.status).toBe(503);
    expectPaidCors(down);
    expect(await down.json()).toEqual({ error: expect.any(String) });
  });

  it('a paid 200 is readable cross-origin: open CORS, the receipt header exposed', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    acceptOk(BASE);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0]), { Origin: 'https://example.org' }), env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const exposed = (res.headers.get('Access-Control-Expose-Headers') ?? '').toLowerCase().split(/\s*,\s*/);
    expect(exposed).toEqual(expect.arrayContaining(['payment-required', 'payment-response']));
  });
});

describe('a valid payment on either network reaches the handler', () => {
  it.each([
    ['Base', 0, BASE],
    ['Arbitrum One', 1, ARBITRUM],
  ] as const)('%s: 200 with the data and a PAYMENT-RESPONSE receipt, settled once', async (_name, index, network) => {
    const terms = await challenge('/api/v1/token/ADBE');
    acceptOk(network);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[index], terms.resource)), env);
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.data.ticker).toBe('ADBE');
    const receipt = decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!);
    expect(receipt).toMatchObject({ success: true, transaction: TX, network });
    expect(res.headers.get('Cache-Control')).toContain('private');

    expect(calls('/verify')).toHaveLength(1);
    expect(calls('/settle')).toHaveLength(1);
    for (const c of [...calls('/verify'), ...calls('/settle')]) {
      expect(c.body.x402Version).toBe(2);
      expect(c.body.paymentRequirements).toMatchObject({ network, amount: '2000', asset: terms.accepts[index].asset });
    }
  });

  it('a paid route never answers 304: the caller pays again and gets the body and the receipt', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    acceptOk(BASE);
    const first = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(first.status).toBe(200);
    const tag = first.headers.get('ETag')!;
    expect(tag).toBeTruthy();
    acceptOk(BASE);
    const again = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0]), { 'If-None-Match': tag }), env);
    expect(again.status).toBe(200);
    expect((await again.json<any>()).data.ticker).toBe('ADBE');
    expect(again.headers.get('PAYMENT-RESPONSE')).toBeTruthy();
  });

  it('a paid 200 is never written to the free-route cache', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    acceptOk(BASE);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(200);
    expect(await caches.default.match('https://x/api/v1/token/ADBE')).toBeUndefined();
  });

  it('a handler error (unknown ticker) is never settled: 404, no receipt', async () => {
    const terms = await challenge('/api/v1/token/ZZZZ');
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    const res = await app.fetch(paidRequest('/api/v1/token/ZZZZ', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(404);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(calls('/settle')).toHaveLength(0);
  });
});

describe('a paid request the handler refuses is never settled', () => {
  // x402 Bazaar catalogs publish each route's template (`:param`), and x402scan probes the OpenAPI one
  // (`{param}`, sent as %7Bparam%7D), both literally: unpaid it gets the 402, paid it gets the
  // handler's 400, never settled.
  it.each([
    '/api/v1/token/:param', '/api/v1/token/:param/events', '/api/v1/snapshot/:param',
    '/api/v1/token/{param}', '/api/v1/token/{param}/events', '/api/v1/snapshot/{param}',
  ])('%s (a route template) answers 402 unpaid', async (path) => {
    const res = await app.fetch(new Request(`https://x${path}`), env);
    expect(res.status).toBe(402);
    expect(paymentRequiredOf(res).accepts.length).toBeGreaterThan(0);
  });

  it.each([
    ['/api/v1/token/:param', 400],
    ['/api/v1/token/:param/events', 400],
    ['/api/v1/token/{param}', 400],
    ['/api/v1/snapshot/{param}', 400],
    ['/api/v1/token/ADBE/events?cursor=not-base64', 400],
    ['/api/v1/incidents?type=everything', 400],
    ['/api/v1/snapshot/ADBE', 400],
    ['/api/v1/token/ZZZZ/events', 404],
  ])('%s: verified, then %i with no receipt and no settle call', async (path, status) => {
    const terms = await challenge(path);
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    const res = await app.fetch(paidRequest(path, paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(status);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(calls('/verify')).toHaveLength(1);
    expect(calls('/settle')).toHaveLength(0);
  });
});

describe('a mismatched or refused payment is a 402 that reads no D1', () => {
  async function refused(mutate: (accepted: any) => any, expectVerify = 0) {
    const terms = await challenge('/api/v1/token/ADBE');
    const accepted = mutate(structuredClone(terms.accepts[0]));
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(accepted)), { ...env, DB: proxy });
    expect(res.status).toBe(402);
    const body = await res.text();
    expect(body).not.toContain('"data"');
    expect(body).not.toContain('total_supply');
    expect(counts.statements).toBe(0);
    expect(calls('/verify')).toHaveLength(expectVerify);
    expect(calls('/settle')).toHaveLength(0);
    return paymentRequiredOf(res);
  }

  it('a network the route does not offer (Ethereum mainnet)', async () => {
    const terms = await refused((a) => ({ ...a, network: 'eip155:1' }));
    expect(terms.error).toBe('Invalid payment');
  });

  it('an asset that is not USDC on that network (Base, with the Arbitrum USDC address)', async () => {
    await refused((a) => ({ ...a, asset: ARBITRUM_USDC }));
  });

  it('an amount below the price', async () => {
    await refused((a) => ({ ...a, amount: '1' }));
  });

  it('a different payTo', async () => {
    await refused((a) => ({ ...a, payTo: PAYER }));
  });

  it('a payment the facilitator does not verify', async () => {
    mockVerify(() => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature', payer: PAYER }));
    const terms = await refused((a) => a, 1);
    // The facilitator's reason stays in the server log; the public answer is generic.
    expect(terms.error).toBe('Payment verification failed');
  });

  it('a malformed PAYMENT-SIGNATURE header', async () => {
    const res = await app.fetch(
      new Request('https://x/api/v1/token/ADBE', { headers: { 'PAYMENT-SIGNATURE': 'not base64 json!' } }),
      env
    );
    expect(res.status).toBe(402);
    expect(calls('/verify')).toHaveLength(0);
  });
});

describe('pre-payment abuse: per-IP limit and local checks before any /verify', () => {
  function limiter(success: boolean) {
    const keys: string[] = [];
    return { keys, binding: { limit: async ({ key }: { key: string }) => (keys.push(key), { success }) } };
  }

  it('a request carrying PAYMENT-SIGNATURE is rate-limited per IP before the gate: 429 + Retry-After, CORS, no facilitator call', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    facilitatorCalls.length = 0;
    const lim = limiter(false);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(
      paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0]), { 'cf-connecting-ip': '203.0.113.7' }),
      { ...env, DB: proxy, PUBLIC_LIMITER: lim.binding }
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    // Its own key space: a payer's budget is not the free routes' budget for the same IP.
    expect(lim.keys).toEqual(['pay:203.0.113.7']);
    expect(facilitatorCalls).toHaveLength(0);
    expect(counts.statements).toBe(0);
  });

  it('an unpaid 402 is not rate-limited, and once the gate is warm it costs no facilitator call', async () => {
    const lim = limiter(false);
    const limited = { ...env, PUBLIC_LIMITER: lim.binding };
    await challenge('/api/v1/token/ADBE', limited);
    await challenge('/api/v1/incidents', limited);
    expect(lim.keys).toEqual([]);
    expect(facilitatorCalls.map((c) => c.path)).toEqual(['/supported']);
  });

  it('within the limit a paid request goes through (the limiter is consulted once)', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    const lim = limiter(true);
    acceptOk(BASE);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), { ...env, PUBLIC_LIMITER: lim.binding });
    expect(res.status).toBe(200);
    expect(lim.keys).toEqual(['pay:unknown']);
  });

  /** A limiter that allows `perKey` requests per key, as the platform counter does per period. */
  function budgetLimiter(perKey: number) {
    const used = new Map<string, number>();
    return {
      used,
      binding: {
        limit: async ({ key }: { key: string }) => {
          const n = (used.get(key) ?? 0) + 1;
          used.set(key, n);
          return { success: n <= perKey };
        },
      },
    };
  }

  it('free browsing never consumes a payer\'s budget: a paid request from an IP whose free budget is spent still reaches the gate', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    const lim = budgetLimiter(2);
    const e = { ...env, PUBLIC_LIMITER: lim.binding };
    const ip = { 'cf-connecting-ip': '198.51.100.9' };
    const free = () => app.fetch(new Request('https://x/no-such-page', { headers: ip }), e);
    expect((await free()).status).toBe(404);
    expect((await free()).status).toBe(404);
    expect((await free()).status).toBe(429);
    acceptOk(BASE);
    const paid = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0]), ip), e);
    expect(paid.status).toBe(200);
    expect(lim.used.get('pay:198.51.100.9')).toBe(1);
  });

  it('paying requests never consume the free budget: free routes still answer once the payer\'s budget is spent', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    const lim = budgetLimiter(1);
    const e = { ...env, PUBLIC_LIMITER: lim.binding };
    const ip = { 'cf-connecting-ip': '198.51.100.10' };
    acceptOk(BASE);
    expect((await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0]), ip), e)).status).toBe(200);
    expect((await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0]), ip), e)).status).toBe(429);
    expect((await app.fetch(new Request('https://x/no-such-page', { headers: ip }), e)).status).toBe(404);
    expect(lim.used.get('198.51.100.10')).toBe(1);
  });

  const raw = (s: string) => btoa(s);
  it.each<[string, (accepted: any) => string]>([
    ['not base64', () => 'not base64 json!'],
    ['base64 of something that is not JSON', () => raw('hello')],
    ['a JSON array', () => encodePayment([1, 2])],
    ['x402Version 1 (scheme and network matching an offer)', (a) => encodePayment({ ...paymentPayload(a), x402Version: 1 })],
    ['x402Version 3', (a) => encodePayment({ ...paymentPayload(a), x402Version: 3 })],
    ['no accepted block', (a) => encodePayment({ ...paymentPayload(a), accepted: undefined })],
    ['no payload block', (a) => encodePayment({ ...paymentPayload(a), payload: undefined })],
    ['scheme upto', (a) => encodePayment(paymentPayload({ ...a, scheme: 'upto' }))],
    ['a network not offered', (a) => encodePayment(paymentPayload({ ...a, network: 'eip155:1' }))],
    ['the other network\'s USDC', (a) => encodePayment(paymentPayload({ ...a, asset: ARBITRUM_USDC }))],
    ['another payTo', (a) => encodePayment(paymentPayload({ ...a, payTo: PAYER }))],
    ['an amount no route charges', (a) => encodePayment(paymentPayload({ ...a, amount: '1' }))],
    ['an amount that is not decimal digits', (a) => encodePayment(paymentPayload({ ...a, amount: '2e3' }))],
  ])('malformed PAYMENT-SIGNATURE (%s): refused locally, 402 with the terms, no /verify', async (_label, header) => {
    const terms = await challenge('/api/v1/token/ADBE');
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE', { headers: { 'PAYMENT-SIGNATURE': header(terms.accepts[0]) } }), env);
    expect(res.status).toBe(402);
    const again = paymentRequiredOf(res);
    expect(again.accepts).toHaveLength(2);
    expect(again.error).toBe('Invalid payment');
    expect(calls('/verify')).toHaveLength(0);
    expect(calls('/settle')).toHaveLength(0);
  });
});

describe('the amounts the local check allows come from the paid route table', () => {
  it('every amount a paid route quotes, per network, and nothing else', () => {
    const amounts = routeAmounts(paidRoutes(PAY_TO));
    expect([...amounts.keys()]).toEqual([BASE, ARBITRUM]);
    for (const n of [BASE, ARBITRUM]) expect([...amounts.get(n)!].sort()).toEqual(['10000', '2000', '5000']);
  });

  it('adding a route with a new price allows that price, with no second list to edit', () => {
    const routes = paidRoutes(PAY_TO);
    const extra = structuredClone(routes['/api/v1/incidents']) as any;
    extra.accepts = extra.accepts.map((a: any) => ({ ...a, price: { ...a.price, amount: '30000' } }));
    const amounts = routeAmounts({ ...routes, '/api/v1/new-route': extra });
    for (const n of [BASE, ARBITRUM]) expect(amounts.get(n)!.has('30000')).toBe(true);
  });

  it('a payment for another paid route\'s price passes the local check and is refused by the per-route match, still before /verify', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload({ ...terms.accepts[0], amount: '10000' })), env);
    expect(res.status).toBe(402);
    expect(paymentRequiredOf(res).error).toBe('Invalid payment');
    expect(calls('/verify')).toHaveLength(0);
  });
});

describe('local payment refusal replaces the library\'s payment extraction', () => {
  it('the gate reads the payment itself: the base extractPayment is never called, the request is never rewritten', async () => {
    const base = vi.spyOn(x402HTTPResourceServer.prototype as any, 'extractPayment');
    try {
      const terms = await challenge('/api/v1/token/ADBE');
      const refusedReq = paidRequest('/api/v1/token/ADBE', paymentPayload({ ...terms.accepts[0], payTo: PAYER }));
      const refused = await app.fetch(refusedReq, env);
      expect(refused.status).toBe(402);
      expect(paymentRequiredOf(refused).error).toBe('Invalid payment');
      acceptOk(BASE);
      const ok = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
      expect(ok.status).toBe(200);
      expect(calls('/verify')).toHaveLength(1);
      expect(base).not.toHaveBeenCalled();
    } finally {
      base.mockRestore();
    }
  });
});

describe('facilitator error text never reaches the public', () => {
  const SECRET = 'facilitator-internal-detail-7f3a';
  function leaks(res: Response, body: string): boolean {
    let all = body;
    res.headers.forEach((v, k) => {
      all += `\n${k}: ${v}`;
      if (k === 'payment-required') all += JSON.stringify(decodePaymentRequiredHeader(v));
      if (k === 'payment-response') all += JSON.stringify(decodePaymentResponseHeader(v));
    });
    return all.includes(SECRET);
  }
  let errors: ReturnType<typeof vi.spyOn>;
  let warns: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errors.mockRestore();
    warns.mockRestore();
  });
  const logged = () => JSON.stringify([...errors.mock.calls, ...warns.mock.calls].map((a) => a.map(String)));

  it('verify refused with a free-text reason: 402 with a generic error, the reason only in the log', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    mockVerify(() => ({ isValid: false, invalidReason: `bad ${SECRET}`, invalidMessage: SECRET, payer: PAYER }));
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(402);
    expect(paymentRequiredOf(res).error).toBe('Payment verification failed');
    expect(leaks(res, await res.text())).toBe(false);
    expect(logged()).toContain(SECRET);
  });

  it('verify answered 500 with text: 502 with a generic error, the text only in the log', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    mockVerify(() => new Response(`stack ${SECRET}`, { status: 500 }));
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(502);
    expect(leaks(res, await res.text())).toBe(false);
    expect(logged()).toContain(SECRET);
  });

  it('verify answered 200 with garbage: 502 with a generic {error}, CORS, the garbage only in the log', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    mockVerify(() => new Response(`<html>${SECRET}`, { status: 200 }));
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: expect.any(String) });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(leaks(res, body)).toBe(false);
    expect(logged()).toContain(SECRET);
  });

  it('settle failed with a message: 402 whose PAYMENT-RESPONSE is generic, the message only in the log', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle((body) => ({ success: false, errorReason: `r ${SECRET}`, errorMessage: SECRET, transaction: '', network: body.paymentRequirements.network, payer: PAYER }));
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(402);
    const receipt = decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!);
    expect(receipt).toMatchObject({ success: false, errorReason: 'Settlement failed', network: BASE });
    expect(receipt.errorMessage).toBeUndefined();
    expect(leaks(res, await res.text())).toBe(false);
    expect(logged()).toContain(SECRET);
  });

  it('settle answered 200 with garbage: 502 with a generic {error}, no receipt text leaked', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle(() => new Response(`{"oops":"${SECRET}"}`, { status: 200 }));
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).not.toContain('total_supply');
    expect(leaks(res, body)).toBe(false);
    expect(logged()).toContain(SECRET);
  });
});

describe('facilitator outage vs a bad payment', () => {
  let errors: ReturnType<typeof vi.spyOn>;
  let warns: ReturnType<typeof vi.spyOn>;
  let logs: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const events = () =>
    logs.mock.calls
      .map((args: unknown[]) => {
        try {
          return JSON.parse(String(args[0]));
        } catch {
          return null;
        }
      })
      .filter((l: any) => l && typeof l.evt === 'string' && l.evt.startsWith('x402_'))
      .map((l: any) => `${l.evt} ${l.status}`);

  async function pay() {
    const terms = await challenge('/api/v1/token/ADBE');
    logs.mockClear();
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), { ...env, DB: proxy });
    const body = await res.text();
    expect(body).not.toContain('total_supply');
    expect(counts.statements).toBe(0);
    expect(calls('/settle')).toHaveLength(0);
    return { res, body };
  }

  async function expectRetryable(answer: Parameters<typeof mockVerify>[0]) {
    mockVerify(answer);
    const { res, body } = await pay();
    expect([502, 503]).toContain(res.status);
    expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(JSON.parse(body)).toEqual({ error: 'The payment facilitator could not be reached; try again shortly.' });
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(events()).toEqual([`x402_error ${res.status}`]);
  }

  it('verify 500 with a text body: a retryable 5xx with Retry-After, logged x402_error, not a refused payment', async () => {
    await expectRetryable(() => new Response('upstream exploded', { status: 500 }));
  });

  it('verify 503 with JSON that is not a verify answer: a retryable 5xx', async () => {
    await expectRetryable(() => new Response('{"error":"overloaded"}', { status: 503, headers: { 'content-type': 'application/json' } }));
  });

  it('verify 500 with a verify-shaped JSON (isValid false): the facilitator failed, a retryable 5xx', async () => {
    await expectRetryable(() => new Response('{"isValid":false,"invalidReason":"unexpected_verify_error"}', { status: 500 }));
  });

  it('verify 429 (the facilitator throttles us): a retryable 5xx', async () => {
    await expectRetryable(() => new Response('{"error":"rate limited"}', { status: 429 }));
  });

  it('verify 200 that is not JSON: a retryable 5xx', async () => {
    await expectRetryable(() => new Response('<html>gateway', { status: 200 }));
  });

  it('verify network error (fetch() rejects): a retryable 5xx', async () => {
    await expectRetryable(() => {
      throw new TypeError('Network connection lost.');
    });
  });

  it('verify timeout: a retryable 5xx after the facilitator timeout, not a hung request', async () => {
    __setX402TimingForTest({ facilitatorTimeoutMs: 100 });
    await expectRetryable((_body, signal) => hangUntilAborted(signal));
  });

  it.each<[string, () => object | Response]>([
    ['200 isValid false (invalid signature)', () => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature', payer: PAYER })],
    ['200 isValid false (insufficient funds)', () => ({ isValid: false, invalidReason: 'insufficient_funds', payer: PAYER })],
    ['400 isValid false (mismatched requirement)', () => new Response('{"isValid":false,"invalidReason":"invalid_exact_evm_payload_recipient_mismatch"}', { status: 400 })],
  ])('a genuine refusal (%s): 402 "Payment verification failed", logged x402_payment_rejected', async (_label, answer) => {
    mockVerify(answer);
    const { res } = await pay();
    expect(res.status).toBe(402);
    expect(paymentRequiredOf(res).error).toBe('Payment verification failed');
    expect(res.headers.get('Retry-After')).toBeNull();
    expect(events()).toEqual(['x402_payment_rejected 402']);
  });

  it('settlement throwing after a 200 handler: a retryable 502, no data, no bare 402, logged x402_settle_failed', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    logs.mockClear();
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    vi.spyOn(x402HTTPResourceServer.prototype, 'processSettlement').mockRejectedValueOnce(new Error('settle exploded'));
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    const body = await res.text();
    expect(res.status).toBe(502);
    expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(JSON.parse(body)).toEqual({ error: expect.any(String) });
    expect(body).not.toContain('total_supply');
    expect(body).not.toContain('settle exploded');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(events()).toEqual(['x402_settle_failed 502']);
  });
});

describe('x402 v1 clients', () => {
  // A v1 client (x402-fetch 1.x) reads the terms from the 402 body and pays with an X-PAYMENT
  // header carrying an x402Version 1 payload. @x402/core 2.28 reads only PAYMENT-SIGNATURE, so such
  // a request is answered 402 again and never served. /docs says v1 clients are not accepted.
  it('an X-PAYMENT v1 payment is not accepted: 402, never verified, never served', async () => {
    const v1 = {
      x402Version: 1,
      scheme: 'exact',
      network: 'base',
      payload: paymentPayload({ payTo: PAY_TO, amount: '2000' }).payload,
    };
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE', { headers: { 'X-PAYMENT': encodePayment(v1) } }), env);
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('"data"');
    expect(calls('/verify')).toHaveLength(0);
  });
});

describe('the facilitator boundary', () => {
  it('facilitator unreachable: the paid route fails closed (503 with Retry-After, no data, no D1)', async () => {
    __resetX402ForTest();
    facilitatorState.supported = 'down';
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, DB: proxy });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(await res.text()).not.toContain('"data"');
    expect(counts.statements).toBe(0);
    __resetX402ForTest();
  });

  it.each([
    undefined,
    '',
    'not-an-address',
    '0x1234',
    // EIP-55: mixed case must be the checksum (this is 0x…dEaD with two letters' case swapped).
    '0x000000000000000000000000000000000000DEad',
    // All upper case is not a checksum either (viem strict: only all-lowercase skips the check).
    '0x000000000000000000000000000000000000DEAD',
    ' 0x000000000000000000000000000000000000dEaD',
  ])('PAY_TO_ADDRESS %j: the paid route fails closed (503, no terms, no data, no D1, no facilitator call)', async (payTo) => {
    __resetX402ForTest();
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, PAY_TO_ADDRESS: payTo, DB: proxy });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(await res.text()).not.toContain('"data"');
    expect(counts.statements).toBe(0);
    expect(facilitatorCalls).toHaveLength(0);
  });

  it('a configuration problem is logged once per isolate and configuration, not per request', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 3; i++) {
        const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, PAY_TO_ADDRESS: 'nope-1' });
        expect(res.status).toBe(503);
      }
      expect(errors.mock.calls.filter((a) => /PAY_TO_ADDRESS/.test(String(a[0])))).toHaveLength(1);
      await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, PAY_TO_ADDRESS: 'nope-2' });
      expect(errors.mock.calls.filter((a) => /PAY_TO_ADDRESS/.test(String(a[0])))).toHaveLength(2);
    } finally {
      errors.mockRestore();
    }
  });

  it.each([
    '0x000000000000000000000000000000000000dEaD', // EIP-55 checksum
    '0x000000000000000000000000000000000000dead', // all lowercase: no checksum to check (viem strict)
  ])('PAY_TO_ADDRESS %s is accepted', async (payTo) => {
    __resetX402ForTest();
    const terms = await challenge('/api/v1/token/ADBE', { ...env, PAY_TO_ADDRESS: payTo });
    expect(terms.accepts[0].payTo.toLowerCase()).toBe(payTo.toLowerCase());
  });

  it.each([
    ['CDP_API_KEY_ID', undefined],
    ['CDP_API_KEY_ID', ''],
    ['CDP_API_KEY_SECRET', undefined],
    ['CDP_API_KEY_SECRET', ''],
  ])('%s %j: the paid route fails closed (503, no unauthenticated facilitator call)', async (name, value) => {
    __resetX402ForTest();
    const sign = vi.spyOn(crypto.subtle, 'sign');
    try {
      const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, [name]: value });
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBeTruthy();
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
      expect(facilitatorCalls).toHaveLength(0);
      expect(sign).not.toHaveBeenCalled();
    } finally {
      sign.mockRestore();
    }
  });

  it('the test pool runs with a throwaway CDP key (vitest.config.ts), so every facilitator call is authenticated', async () => {
    __resetX402ForTest();
    expect(env.CDP_API_KEY_ID).toBeTruthy();
    expect(env.CDP_API_KEY_SECRET).toBeTruthy();
    await challenge('/api/v1/token/ADBE');
    expect(calls('/supported')[0].headers.authorization).toMatch(/^Bearer /);
  });

  it('the /supported answer is fetched once per isolate, not per request', async () => {
    __resetX402ForTest();
    await challenge('/api/v1/token/ADBE');
    await challenge('/api/v1/incidents');
    await challenge('/api/v1/snapshot/ADBE?block=1');
    expect(calls('/supported')).toHaveLength(1);
  });

  it('with CDP keys set, /supported, /verify and /settle carry a CDP JWT (generated inside workerd)', async () => {
    const keyed = { ...env, ...(await throwawayCdpKey()) };

    __resetX402ForTest();
    const terms = await challenge('/api/v1/token/ADBE', keyed);
    acceptOk(ARBITRUM);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[1])), keyed);
    expect(res.status).toBe(200);
    for (const [path, method] of [
      ['/supported', 'GET'],
      ['/verify', 'POST'],
      ['/settle', 'POST'],
    ]) {
      const [call] = calls(path);
      expect(call.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      // A JWT's claims (base64url JSON): not an x402 header, so no @x402/core helper applies.
      const part = call.headers.authorization.split('.')[1];
      const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')), (ch) => ch.charCodeAt(0));
      const claims = JSON.parse(new TextDecoder().decode(bytes));
      expect(claims.sub).toBe('test-key-id');
      expect(claims.uris).toEqual([`${method} api.cdp.coinbase.com/platform/v2/x402${path}`]);
    }
    __resetX402ForTest();
  });
});

describe('gate lifecycle: built once per isolate, initialised inside a request', () => {
  const MINUTE = 60_000;
  let clock = 0;
  function useClock() {
    clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  }
  // The gate starts nothing in the background, so nothing can call process.exit (@x402/hono's
  // background init does when the facilitator lacks a network a route offers).
  let exit: { mock: { calls: unknown[] } };
  beforeEach(() => {
    __resetX402ForTest();
    exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });
  afterEach(async () => {
    // Let any stray background rejection run before the check.
    await new Promise((r) => setTimeout(r, 20));
    expect(exit).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    __resetX402ForTest();
  });

  it('/supported without Arbitrum: the 402 quotes Base only (no 500, no process.exit)', async () => {
    facilitatorState.supported = 'base-only';
    const terms = await challenge('/api/v1/token/ADBE');
    expect(terms.accepts.map((a: any) => a.network)).toEqual([BASE]);
    expect(terms.accepts[0]).toMatchObject({ asset: BASE_USDC, amount: '2000' });
  });

  it('a Base-only payment still works while Arbitrum is missing', async () => {
    facilitatorState.supported = 'base-only';
    const terms = await challenge('/api/v1/token/ADBE');
    acceptOk(BASE);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
    expect(res.status).toBe(200);
  });

  /** A request served with an ExecutionContext, as on Workers; resolves once the response is
   * there AND every background task it registered (a gate refresh) has finished. */
  async function fetchSettled(path: string, e: any = env): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request(`https://x${path}`), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('a partial /supported answer is re-checked after a few minutes, not an hour', async () => {
    useClock();
    facilitatorState.supported = 'base-only';
    expect((await challenge('/api/v1/token/ADBE')).accepts).toHaveLength(1);
    facilitatorState.supported = 'ok';
    clock += MINUTE;
    expect((await challenge('/api/v1/token/ADBE')).accepts).toHaveLength(1);
    expect(calls('/supported')).toHaveLength(1);
    clock += 5 * MINUTE;
    // The request that finds the gate stale is served from it while the refresh runs.
    expect(paymentRequiredOf(await fetchSettled('/api/v1/token/ADBE')).accepts).toHaveLength(1);
    expect(calls('/supported')).toHaveLength(2);
    expect((await challenge('/api/v1/token/ADBE')).accepts).toHaveLength(2);
    expect(calls('/supported')).toHaveLength(2);
  });

  it('a stale gate keeps quoting while /supported hangs: the refresh runs in the background (waitUntil), once', async () => {
    useClock();
    await challenge('/api/v1/token/ADBE');
    clock += 61 * MINUTE;
    facilitatorState.supported = 'hang';
    const ctx1 = createExecutionContext();
    const ctx2 = createExecutionContext();
    // Neither request waits for the hanging lookup.
    const r1 = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env, ctx1);
    const r2 = await app.fetch(new Request('https://x/api/v1/incidents'), env, ctx2);
    expect(r1.status).toBe(402);
    expect(r2.status).toBe(402);
    expect(paymentRequiredOf(r1).accepts).toHaveLength(2);
    // Single-flight: one refresh for both requests.
    expect(calls('/supported')).toHaveLength(2);
    releaseSupported();
    await waitOnExecutionContext(ctx1);
    await waitOnExecutionContext(ctx2);
    // Refreshed: fresh for another hour, no new lookup.
    await challenge('/api/v1/token/ADBE');
    expect(calls('/supported')).toHaveLength(2);
  });

  it('a stale gate whose refresh times out keeps quoting, and the refresh is retried after the backoff', async () => {
    __setX402TimingForTest({ supportedTimeoutMs: 50 });
    useClock();
    await challenge('/api/v1/token/ADBE');
    clock += 61 * MINUTE;
    facilitatorState.supported = 'hang';
    const res = await fetchSettled('/api/v1/token/ADBE');
    expect(res.status).toBe(402);
    expect(calls('/supported')).toHaveLength(2);
    // Still the old terms, and no new lookup inside the backoff.
    expect((await challenge('/api/v1/token/ADBE')).accepts).toHaveLength(2);
    expect(calls('/supported')).toHaveLength(2);
    facilitatorState.supported = 'ok';
    clock += MINUTE;
    await fetchSettled('/api/v1/token/ADBE');
    expect(calls('/supported')).toHaveLength(3);
  });

  it('cold start: concurrent first requests share one /supported lookup', async () => {
    facilitatorState.supported = 'hang';
    const p1 = app.fetch(new Request('https://x/api/v1/token/ADBE'), env, createExecutionContext());
    const p2 = app.fetch(new Request('https://x/api/v1/incidents'), env, createExecutionContext());
    await new Promise((r) => setTimeout(r, 50));
    releaseSupported();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(402);
    expect(r2.status).toBe(402);
    expect(calls('/supported')).toHaveLength(1);
  });

  it('cold start: a /supported answer just inside its timeout (4.9 s) still quotes: the first request gets 402, not 503', async () => {
    // The refresh is more than the fetch: JWT signing before it, initialize() after it. Model their
    // cost so the waiting request's own timer has to cover the whole refresh, not only the fetch.
    const init = x402HTTPResourceServer.prototype.initialize;
    vi.spyOn(x402HTTPResourceServer.prototype, 'initialize').mockImplementation(async function (this: any) {
      await new Promise((r) => setTimeout(r, 300));
      return init.call(this);
    });
    facilitatorState.supportedDelayMs = 4_900;
    const res = await fetchSettled('/api/v1/token/ADBE');
    expect(res.status).toBe(402);
    expect(paymentRequiredOf(res).accepts).toHaveLength(2);
    expect(calls('/supported')).toHaveLength(1);
  }, 30_000);

  it('cold start: a /supported lookup that hangs is cut short (503 + Retry-After, not a hung request)', async () => {
    __setX402TimingForTest({ supportedTimeoutMs: 50 });
    facilitatorState.supported = 'hang';
    const started = performance.now();
    const res = await fetchSettled('/api/v1/token/ADBE');
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(calls('/supported')).toHaveLength(1);
  });

  it('a refresh that answers but lists none of our networks drops the stale gate: 503 + Retry-After, no old terms', async () => {
    useClock();
    await challenge('/api/v1/token/ADBE');
    clock += 61 * MINUTE;
    facilitatorState.supported = 'v1-only';
    await fetchSettled('/api/v1/token/ADBE');
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
  });

  it('a refresh that fails in transport (500) keeps the previous, validated gate', async () => {
    useClock();
    await challenge('/api/v1/token/ADBE');
    clock += 61 * MINUTE;
    facilitatorState.supported = 'down';
    await fetchSettled('/api/v1/token/ADBE');
    expect((await challenge('/api/v1/token/ADBE')).accepts).toHaveLength(2);
  });

  it('no v2 network supported: 503 with Retry-After, never cached, retried after a short backoff', async () => {
    useClock();
    facilitatorState.supported = 'v1-only';
    for (let i = 0; i < 2; i++) {
      const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBeTruthy();
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
      expect(await res.text()).not.toContain('"data"');
    }
    // The second request was inside the backoff: no second lookup.
    expect(calls('/supported')).toHaveLength(1);
    facilitatorState.supported = 'ok';
    clock += MINUTE;
    expect((await challenge('/api/v1/token/ADBE')).accepts).toHaveLength(2);
    expect(calls('/supported')).toHaveLength(2);
  });

  it('a full /supported answer is kept for the hour (one lookup for many requests)', async () => {
    useClock();
    await challenge('/api/v1/token/ADBE');
    clock += 30 * MINUTE;
    await challenge('/api/v1/incidents');
    expect(calls('/supported')).toHaveLength(1);
    clock += 31 * MINUTE;
    expect((await fetchSettled('/api/v1/incidents')).status).toBe(402);
    expect(calls('/supported')).toHaveLength(2);
  });

  it('an /api/v1/ path no paid route matches: 404 with no facilitator call and no JWT signed', async () => {
    const keyed = { ...env, ...(await throwawayCdpKey()) };
    const sign = vi.spyOn(crypto.subtle, 'sign');
    for (const path of ['/api/v1/nope', '/api/v1/token', '/api/v1/token/ADBE/events/more', '/api/v1/']) {
      const res = await app.fetch(new Request(`https://x${path}`), keyed);
      expect(res.status).toBe(404);
      expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    }
    expect(facilitatorCalls).toHaveLength(0);
    expect(sign).not.toHaveBeenCalled();
  });

  it('one CDP JWT per facilitator call: 1 for /supported, then 1 for /verify and 1 for /settle', async () => {
    const keyed = { ...env, ...(await throwawayCdpKey()) };
    const sign = vi.spyOn(crypto.subtle, 'sign');
    const terms = await challenge('/api/v1/token/ADBE', keyed);
    expect(sign).toHaveBeenCalledTimes(1);
    acceptOk(BASE);
    const res = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), keyed);
    expect(res.status).toBe(200);
    expect(sign).toHaveBeenCalledTimes(3);
  });

  it('the 402 still carries the Bazaar declaration while no code is generated from strings (as on Workers)', async () => {
    // Workers refuse `new Function`; Ajv (Bazaar schema validation in @x402/hono) depends on it.
    const RealFunction = globalThis.Function;
    const generated: string[] = [];
    globalThis.Function = new Proxy(RealFunction, {
      construct(_target, args) {
        generated.push(String(args[args.length - 1]).slice(0, 80));
        throw new EvalError('Code generation from strings disallowed for this context');
      },
      apply(_target, _this, args) {
        generated.push(String(args[args.length - 1]).slice(0, 80));
        throw new EvalError('Code generation from strings disallowed for this context');
      },
    });
    const errors = vi.spyOn(console, 'error');
    const warns = vi.spyOn(console, 'warn');
    try {
      const ev = (await challenge('/api/v1/token/ADBE/events')).extensions.bazaar;
      expect(ev.routeTemplate).toBe('/api/v1/token/:param/events');
      expect(ev.info.input.method).toBe('GET');
    } finally {
      globalThis.Function = RealFunction;
    }
    expect(generated).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    expect(warns).not.toHaveBeenCalled();
  });
});

describe('the x402 log line', () => {
  it('x402_challenge, x402_paid, x402_error and x402_settle_failed, one line per paid-route request', async () => {
    const spy = vi.spyOn(console, 'log');
    try {
      const terms = await challenge('/api/v1/token/ADBE');
      acceptOk(BASE);
      await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
      // A paid request for an unknown ticker: the handler's 404, never settled.
      const unknown = await challenge('/api/v1/token/ZZZZ');
      mockVerify(() => ({ isValid: true, payer: PAYER }));
      await app.fetch(paidRequest('/api/v1/token/ZZZZ', paymentPayload(unknown.accepts[0])), env);
      // A verified payment whose settlement fails: a 402 carrying a failed PAYMENT-RESPONSE.
      mockVerify(() => ({ isValid: true, payer: PAYER }));
      mockSettle((body) => ({ success: false, errorReason: 'insufficient_funds', transaction: '', network: body.paymentRequirements.network, payer: PAYER }));
      const failed = await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
      expect(failed.status).toBe(402);
      expect(decodePaymentResponseHeader(failed.headers.get('PAYMENT-RESPONSE')!)).toMatchObject({ success: false });
      expect(await failed.text()).not.toContain('total_supply');
      const events = spy.mock.calls
        .map((args) => {
          try {
            return JSON.parse(String(args[0]));
          } catch {
            return null;
          }
        })
        .filter((l) => l && typeof l.evt === 'string' && l.evt.startsWith('x402_'))
        .map((l) => `${l.evt} ${l.status}`);
      expect(events).toEqual(['x402_challenge 402', 'x402_paid 200', 'x402_challenge 402', 'x402_error 404', 'x402_settle_failed 402']);
    } finally {
      spy.mockRestore();
    }
  });

  function x402Lines(spy: { mock: { calls: unknown[][] } }) {
    return spy.mock.calls
      .map((args) => {
        try {
          return JSON.parse(String(args[0]));
        } catch {
          return null;
        }
      })
      .filter((l) => l && typeof l.evt === 'string' && l.evt.startsWith('x402_'));
  }

  it('a 402 answering a payment (refused, never settled) is x402_payment_rejected, not a challenge', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    const spy = vi.spyOn(console, 'log');
    try {
      mockVerify(() => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature', payer: PAYER }));
      await app.fetch(paidRequest('/api/v1/token/ADBE', paymentPayload(terms.accepts[0])), env);
      await app.fetch(new Request('https://x/api/v1/token/ADBE', { headers: { 'PAYMENT-SIGNATURE': 'garbage!' } }), env);
      await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
      expect(x402Lines(spy).map((l) => `${l.evt} ${l.status}`)).toEqual([
        'x402_payment_rejected 402',
        'x402_payment_rejected 402',
        'x402_challenge 402',
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a well-formed payment sent to another letter case of a paid path never reaches /verify (no limiter-key bypass)', async () => {
    const terms = await challenge('/api/v1/token/ADBE');
    facilitatorCalls.length = 0;
    for (const path of ['/API/V1/TOKEN/ADBE', '/Api/v1/token/ADBE', '/api/V1/token/ADBE', '/api/v1//token/ADBE', '/api/v1/token/ADBE/']) {
      const res = await app.fetch(paidRequest(path, paymentPayload(terms.accepts[0])), env);
      expect(res.status, path).toBe(404);
    }
    expect(facilitatorCalls.filter((c) => c.path.endsWith('/verify') || c.path.endsWith('/settle'))).toHaveLength(0);
  });

  it('a path in another letter case is not a paid route (Hono routes case-sensitively): 404, no x402 line, no facilitator call', async () => {
    const spy = vi.spyOn(console, 'log');
    try {
      const res = await app.fetch(new Request('https://x/API/V1/TOKEN/ADBE'), env);
      expect(res.status).toBe(404);
      expect(x402Lines(spy)).toEqual([]);
      expect(facilitatorCalls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});
