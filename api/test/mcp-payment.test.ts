import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import { __resetX402ForTest, __setX402TimingForTest } from '../src/x402-gate.js';
import { MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, paidCall } from '../src/mcp/payment.js';
import { errorResult, jsonResult } from '../src/mcp/protocol.js';
import { SNAPSHOT_PRICE, TOKEN_PRICE } from '../src/x402-prices.js';
import {
  ARBITRUM,
  BASE,
  PAYER,
  facilitatorCalls,
  facilitatorState,
  hangUntilAborted,
  mockSettle,
  mockVerify,
  paymentPayload,
  resetFacilitatorMock,
} from './helpers/x402.js';

// x402 over MCP, as @x402/mcp carries it: the payment in params._meta["x402/payment"], the terms in
// an isError result whose structuredContent is the PaymentRequired object, the receipt in
// result._meta["x402/payment-response"]. Verified and settled through the gate's own resource server.

const PAY_TO = '0x000000000000000000000000000000000000dEaD';
const TX = '0x' + '5e'.repeat(32);
const env = { ...rawEnv, PAY_TO_ADDRESS: PAY_TO, PUBLIC_LIMITER: undefined };

let handlerRuns = 0;

/** A route that runs paidCall around a stand-in tool, so the payment flow is tested on its own. */
const harness = new Hono<{ Bindings: Env }>();
harness.post('/call', async (c) => {
  const body = (await c.req.json()) as { tool: string; price: string; meta?: Record<string, unknown>; fail?: boolean };
  const result = await paidCall(c, body.tool, body.price, body.meta, async () => {
    handlerRuns++;
    return body.fail ? errorResult('Token not found.', 'not_found') : jsonResult({ ok: 1 }, 'settled');
  });
  return c.json(result);
});

async function call(body: object, e: typeof env = env): Promise<any> {
  const res = await harness.fetch(new Request('https://x/call', { method: 'POST', body: JSON.stringify(body) }), e);
  return res.json();
}
const terms = async (tool = 'get_token_summary', price = TOKEN_PRICE) => (await call({ tool, price })).structuredContent;
const paid = (accepted: unknown) => ({ [MCP_PAYMENT_META_KEY]: paymentPayload(accepted) });
const calls = (path: string) => facilitatorCalls.filter((c) => c.path === path);

describe('paidCall', () => {
  beforeEach(() => {
    __resetX402ForTest();
    resetFacilitatorMock();
    handlerRuns = 0;
  });

  it('no payment: the terms, at the price on Base and Arbitrum One, for the tool, with no extension and no facilitator call', async () => {
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('challenged');
    const required = result.structuredContent;
    expect(JSON.parse(result.content[0].text)).toEqual(required);
    expect(required.x402Version).toBe(2);
    expect(required.resource.url).toBe('https://pegproof.com/mcp#get_token_summary');
    expect(required.extensions).toBeUndefined();
    expect(required.accepts.map((a: any) => [a.network, a.amount, a.payTo])).toEqual([
      [BASE, '2000', PAY_TO],
      [ARBITRUM, '2000', PAY_TO],
    ]);
    expect(handlerRuns).toBe(0);
    expect([calls('/verify'), calls('/settle')]).toEqual([[], []]);
  });

  // mcp_usage tells "never paid" (challenged) from "paid wrong" (refused); a payment that is there but
  // unusable is the second, with the gate's "Invalid payment", as on the paid routes.
  it.each([
    ['not an object', 'abc'],
    ['an x402 v1 payload', { x402Version: 1, scheme: 'exact', network: 'base', payload: {} }],
    ['a v2 payload without accepted', { x402Version: 2, payload: {} }],
  ])('a payment that is present but malformed (%s): refused with Invalid payment, no facilitator call', async (_label, bad) => {
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: { [MCP_PAYMENT_META_KEY]: bad } });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('refused');
    expect(result.structuredContent.error).toBe('Invalid payment');
    expect(result.structuredContent.accepts).toHaveLength(2);
    expect([calls('/verify'), calls('/settle')]).toEqual([[], []]);
    expect(handlerRuns).toBe(0);
  });

  it('a null payment counts as no payment: challenged with Payment required', async () => {
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: { [MCP_PAYMENT_META_KEY]: null } });
    expect(result.outcome).toBe('challenged');
    expect(result.structuredContent.error).toBe('Payment required');
  });

  it('a payment for a cheaper price does not match the dearer tool: terms again, no /verify', async () => {
    const cheap = (await terms('get_token_summary', TOKEN_PRICE)).accepts[0];
    const result = await call({ tool: 'get_token_snapshot', price: SNAPSHOT_PRICE, meta: paid(cheap) });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('refused');
    expect(result.structuredContent.accepts[0].amount).toBe('10000');
    expect(calls('/verify')).toEqual([]);
    expect(handlerRuns).toBe(0);
  });

  it('verified and settled: the data, with the receipt in x402/payment-response', async () => {
    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle((body) => ({ success: true, transaction: TX, network: body.paymentRequirements.network, payer: PAYER }));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ ok: 1 });
    expect(result.outcome).toBe('settled');
    expect(result._meta[MCP_PAYMENT_RESPONSE_META_KEY]).toMatchObject({ success: true, transaction: TX, network: BASE });
    expect([calls('/verify').length, calls('/settle').length]).toEqual([1, 1]);
  });

  it('a refused verify: the terms with the reason, no handler run, no /settle', async () => {
    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature', payer: PAYER }));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('refused');
    expect(result.structuredContent.x402Version).toBe(2);
    expect(handlerRuns).toBe(0);
    expect(calls('/settle')).toEqual([]);
  });

  it('a tool error after a valid payment is returned as is and never settled', async () => {
    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted), fail: true });
    expect(result).toMatchObject({ isError: true, outcome: 'error', content: [{ type: 'text', text: 'Token not found.' }] });
    expect(calls('/settle')).toEqual([]);
  });

  it('a failed settlement returns the terms, not the data', async () => {
    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle(() => ({ success: false, errorReason: 'insufficient_funds', transaction: '', network: BASE, payer: PAYER }));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('refused');
    expect(result.structuredContent.error).toMatch(/settlement failed/i);
    expect(JSON.stringify(result)).not.toContain('"ok":1');
  });

  it("the facilitator's reason stays in the server log; the public answer is the gate's fixed message", async () => {
    expect((await terms()).error).toBe('Payment required');
    const cheap = (await terms('get_token_summary', TOKEN_PRICE)).accepts[0];
    expect((await call({ tool: 'get_token_snapshot', price: SNAPSHOT_PRICE, meta: paid(cheap) })).structuredContent.error).toBe('Invalid payment');

    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature', payer: PAYER }));
    const refused = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(refused.structuredContent.error).toBe('Payment verification failed');
    expect(JSON.stringify(refused)).not.toContain('invalid_exact_evm_payload_signature');

    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle(() => ({ success: false, errorReason: 'insufficient_funds', transaction: '', network: BASE, payer: PAYER }));
    const unsettled = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(unsettled.structuredContent.error).toBe('Settlement failed');
    expect(JSON.stringify(unsettled)).not.toContain('insufficient_funds');
  });

  // Whether the money moved is unknown when /settle throws: new terms would invite a second payment.
  it('a settlement that throws: no new terms and no data, a retry message instead', async () => {
    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle(() => new Response('upstream timeout', { status: 500 }));
    mockSettle(() => new Response('upstream timeout', { status: 500 }));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: 'text', text: 'The payment could not be completed; try again shortly.' }]);
    expect(JSON.stringify(result)).not.toContain('"ok":1');
  });

  it('a refused settlement carries the failed receipt, cleaned as on the paid routes', async () => {
    const accepted = (await terms()).accepts[0];
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle(() => ({ success: false, errorReason: 'insufficient_funds', errorMessage: 'detail', transaction: TX, network: BASE, payer: PAYER }));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result.structuredContent.error).toBe('Settlement failed');
    expect(result._meta[MCP_PAYMENT_RESPONSE_META_KEY]).toEqual({ success: false, errorReason: 'Settlement failed', network: BASE, transaction: TX, payer: PAYER });
  });

  it('without a configured gate: temporarily unavailable, no terms, no facilitator call', async () => {
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE }, { ...env, PAY_TO_ADDRESS: undefined });
    expect(result).toMatchObject({ isError: true, outcome: 'error', content: [{ type: 'text', text: 'Paid tools are temporarily unavailable.' }] });
    expect(result.structuredContent).toBeUndefined();
    expect(facilitatorCalls).toEqual([]);
  });

  // The facilitator failing is not the payer's fault: as on the paid routes (retryable 5xx there),
  // the answer is "try again", never new terms that read as a refusal, and nothing runs or settles.
  it('facilitator down when the gate is built: temporarily unavailable, no terms, no /verify', async () => {
    facilitatorState.supported = 'down';
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE });
    expect(result).toMatchObject({ isError: true, outcome: 'error', content: [{ type: 'text', text: 'Paid tools are temporarily unavailable.' }] });
    expect(result.structuredContent).toBeUndefined();
    expect(calls('/verify')).toEqual([]);
  });

  it.each<[string, Parameters<typeof mockVerify>[0]]>([
    ['/verify 500', () => new Response('upstream exploded', { status: 500 })],
    ['/verify 503', () => new Response('{"error":"overloaded"}', { status: 503, headers: { 'content-type': 'application/json' } })],
    ['/verify 500 with an isValid false body', () => new Response('{"isValid":false,"invalidReason":"unexpected_verify_error"}', { status: 500 })],
    ['/verify network error', () => {
      throw new TypeError('Network connection lost.');
    }],
  ])('%s: temporarily unavailable, not a refusal; no handler, no /settle', async (_label, answer) => {
    const accepted = (await terms()).accepts[0];
    mockVerify(answer);
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Paid tools are temporarily unavailable.' }] });
    expect(result.structuredContent).toBeUndefined();
    expect(handlerRuns).toBe(0);
    expect(calls('/settle')).toEqual([]);
  });

  it('/verify that never answers: unavailable after the facilitator timeout, not a hung call', async () => {
    __setX402TimingForTest({ facilitatorTimeoutMs: 100 });
    const accepted = (await terms()).accepts[0];
    mockVerify((_body, signal) => hangUntilAborted(signal));
    const result = await call({ tool: 'get_token_summary', price: TOKEN_PRICE, meta: paid(accepted) });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Paid tools are temporarily unavailable.' }] });
    expect(handlerRuns).toBe(0);
    expect(calls('/settle')).toEqual([]);
  });

  // The operator learns why from the log, once per isolate and problem, as on the paid routes.
  it('without a configured gate: the reason is logged once, not on every call', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    try {
      for (let i = 0; i < 3; i++) await call({ tool: 'get_token_summary', price: TOKEN_PRICE }, { ...env, PAY_TO_ADDRESS: undefined });
    } finally {
      spy.mockRestore();
    }
    const config = lines.filter((l) => l.includes('PAY_TO_ADDRESS is missing'));
    expect(config).toHaveLength(1);
    expect(config[0]).toMatch(/MCP paid tools/);
  });
});
