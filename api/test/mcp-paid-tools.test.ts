import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { __resetX402ForTest } from '../src/x402-gate.js';
import { eventsRoute, incidentsRoute, snapshotRoute, tokenRoute } from '../src/paid-routes.js';
import { applySchema } from './helpers/d1-budget.js';
import { PAYER, facilitatorCalls, mockSettle, mockVerify, paymentPayload, resetFacilitatorMock } from './helpers/x402.js';

// The paid tools: the HTTP route's body, at the HTTP route's price, through x402 over MCP. Input the
// route would refuse is refused before any payment is verified, with the route's own message.

const PAY_TO = '0x000000000000000000000000000000000000dEaD';
const TX = '0x' + '5e'.repeat(32);
const env = { ...rawEnv, PAY_TO_ADDRESS: PAY_TO, PUBLIC_LIMITER: undefined };
const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const NVDA_LOOK_ALIKE = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3';
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;

async function seedAdbe(db: D1Database): Promise<void> {
  await db
    .prepare("INSERT OR REPLACE INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')")
    .bind(ADBE)
    .run();
  await db
    .prepare(
      `INSERT OR REPLACE INTO public_token_summary
         (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
          ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d,
          flags, updated_at)
       VALUES (1, 'ADBE', ?, 64000000, '2026-09-20T00:00:00.000Z', '1000000000000000000000',
               '500000000000000000000', '1000000000000000000', 64000000, 'complete', 'complete', 3, 10,
               '[]', '2026-09-20T00:00:00.000Z')`
    )
    .bind(ADBE)
    .run();
}

async function call(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<any> {
  const res = await app.fetch(
    new Request('https://x/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }),
    }),
    env
  );
  return ((await res.json()) as any).result;
}

async function payAndCall(name: string, args: Record<string, unknown>): Promise<any> {
  const accepted = (await call(name, args)).structuredContent.accepts[0];
  mockVerify(() => ({ isValid: true, payer: PAYER }));
  mockSettle((body) => ({ success: true, transaction: TX, network: body.paymentRequirements.network, payer: PAYER }));
  return call(name, args, { 'x402/payment': paymentPayload(accepted) });
}

const httpBody = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const url = (query: Record<string, string>) => new URL(`https://pegproof.com/x?${new URLSearchParams(query)}`);
const calls = (path: string) => facilitatorCalls.filter((c) => c.path === path);

const TOOLS: Array<[name: string, args: Record<string, unknown>, amount: string, http: () => Promise<Response>]> = [
  ['get_token_summary', { token: 'ADBE' }, '2000', () => tokenRoute(env, 'ADBE')],
  ['list_token_events', { token: 'ADBE', limit: 10 }, '5000', () => eventsRoute(env, 'ADBE', url({ limit: '10' }))],
  ['list_incidents', { limit: 10, type: 'all' }, '5000', () => incidentsRoute(env, url({ limit: '10', type: 'all' }))],
  ['get_token_snapshot', { token: 'ADBE', block: 64000000 }, '10000', () => snapshotRoute(env, 'ADBE', url({ block: '64000000' }))],
];

describe('MCP paid tools', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    __resetX402ForTest();
    resetFacilitatorMock();
    await applySchema(env.DB);
    await seedAdbe(env.DB);
  });

  it("each paid tool without payment returns the terms at its route's price", async () => {
    for (const [name, args, amount] of TOOLS) {
      const result = await call(name, args);
      expect(result.isError, name).toBe(true);
      expect(result.structuredContent.accepts.map((a: any) => a.amount), name).toEqual([amount, amount]);
      expect(result.structuredContent.resource.url, name).toBe(`https://pegproof.com/mcp#${name}`);
    }
    expect(calls('/verify')).toEqual([]);
  });

  it("each paid tool, paid, returns exactly the HTTP route's body", async () => {
    for (const [name, args, , http] of TOOLS) {
      const result = await payAndCall(name, args);
      expect(result.isError, name).toBeUndefined();
      const { status, body } = await httpBody(await http());
      expect(status, name).toBe(200);
      expect({ ...result.structuredContent, market_state: undefined }, name).toEqual({ ...body, market_state: undefined });
      expect(result._meta['x402/payment-response'].transaction, name).toBe(TX);
    }
  });

  it("input the route refuses gets the route's message, with a payment attached, and no facilitator call", async () => {
    const accepted = (await call('get_token_summary', { token: 'ADBE' })).structuredContent.accepts[0];
    const meta = { 'x402/payment': paymentPayload(accepted) };
    const cases: Array<[string, Record<string, unknown>, () => Promise<Response>]> = [
      ['get_token_summary', { token: 'ZZZZZQ' }, () => tokenRoute(env, 'ZZZZZQ')],
      ['get_token_summary', { token: 'AD BE' }, () => tokenRoute(env, 'AD BE')],
      ['get_token_summary', {}, () => tokenRoute(env, '')],
      ['list_token_events', { token: 'ADBE', cursor: '!!' }, () => eventsRoute(env, 'ADBE', url({ cursor: '!!' }))],
      ['list_token_events', { token: NVDA_LOOK_ALIKE }, () => eventsRoute(env, NVDA_LOOK_ALIKE, url({}))],
      ['list_incidents', { type: 'bogus' }, () => incidentsRoute(env, url({ type: 'bogus' }))],
      ['list_incidents', { cursor: '!!' }, () => incidentsRoute(env, url({ cursor: '!!' }))],
      ['list_incidents', { token: NVDA_LOOK_ALIKE }, () => incidentsRoute(env, url({ token: NVDA_LOOK_ALIKE }))],
      ['get_token_snapshot', { token: 'ADBE' }, () => snapshotRoute(env, 'ADBE', url({}))],
      ['get_token_snapshot', { token: 'ADBE', block: -1 }, () => snapshotRoute(env, 'ADBE', url({ block: '-1' }))],
    ];
    for (const [name, args, http] of cases) {
      const result = await call(name, args, meta);
      const { status, body } = await httpBody(await http());
      expect(status, `${name} ${JSON.stringify(args)}`).toBeGreaterThanOrEqual(400);
      expect(result, `${name} ${JSON.stringify(args)}`).toMatchObject({ isError: true, content: [{ type: 'text', text: body.error }] });
    }
    expect(calls('/verify')).toEqual([]);
    expect(calls('/settle')).toEqual([]);
  });

  it('a limit outside 1-100 is cut to the range, not refused, as on the HTTP route; the schema says so', async () => {
    const cases: Array<[string, Record<string, unknown>, () => Promise<Response>]> = [
      ['list_token_events', { token: 'ADBE', limit: 500 }, () => eventsRoute(env, 'ADBE', url({ limit: '500' }))],
      ['list_incidents', { limit: 0, type: 'all' }, () => incidentsRoute(env, url({ limit: '0', type: 'all' }))],
    ];
    for (const [name, args, http] of cases) {
      const result = await payAndCall(name, args);
      expect(result.isError, name).toBeUndefined();
      const { body } = await httpBody(await http());
      expect({ ...result.structuredContent, market_state: undefined }, name).toEqual({ ...body, market_state: undefined });
    }
    const res = await app.fetch(
      new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
      env
    );
    const { tools } = ((await res.json()) as any).result;
    for (const name of ['list_token_events', 'list_incidents']) {
      const limit = tools.find((t: any) => t.name === name).inputSchema.properties.limit;
      expect(limit.description, name).toMatch(/above 100 is cut to 100/);
      // The schema keeps the range an agent should send; the description says what the server does
      // with a value outside it.
      expect([limit.minimum, limit.maximum], name).toEqual([1, 100]);
    }
  });

  it('get_token_summary on a look-alike address is a billed answer, as on the HTTP route', async () => {
    const result = await payAndCall('get_token_summary', { token: NVDA_LOOK_ALIKE });
    expect(result.structuredContent.data.impostor.address).toBe(NVDA_LOOK_ALIKE);
    expect(calls('/settle')).toHaveLength(1);
  });

  it('descriptions keep the vocabulary rules, a short first sentence, and the price', async () => {
    const res = await app.fetch(
      new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
      env
    );
    const { tools } = ((await res.json()) as any).result;
    expect(tools.map((t: any) => t.name)).toEqual(['check_address', 'list_address_issuers', 'find_token', 'get_token_summary', 'list_token_events', 'list_incidents', 'get_token_snapshot']);
    for (const free of tools.slice(0, 2)) expect(free.annotations.idempotentHint, free.name).toBe(true);
    for (const [name, , amount] of TOOLS) {
      const t = tools.find((x: any) => x.name === name);
      expect(t.description, name).not.toMatch(VERDICT);
      expect(t.description.split(/(?<=[.:?])\s/)[0].length, name).toBeLessThanOrEqual(120);
      expect(t.description, name).toContain(`Costs $${Number(amount) / 1e6} per call, paid with x402 (USDC on Base or Arbitrum One).`);
      // A repeated paid call is charged again: a host must not retry it as if it had no effect.
      expect(t.annotations.idempotentHint, name).toBe(false);
    }
  });
});
