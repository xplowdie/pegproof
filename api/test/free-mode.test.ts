import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import wranglerConfig from '../wrangler.jsonc?raw';
import app from '../src/index.js';
import { applySchema } from './helpers/d1-budget.js';
import { facilitatorCalls } from './helpers/x402.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { __resetX402ForTest } from '../src/x402-gate.js';

// Everything free (decided 2026-11-27): with
// PAYMENTS anything but "1" no route answers 402 and nothing quotes a price. The x402 code stays behind
// the switch; vitest pins PAYMENTS '1' so the existing payment tests keep running, and every test here
// sets '0' on the env it passes.

const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const env = { ...rawEnv, PAYMENTS: '0', PUBLIC_LIMITER: undefined } as typeof rawEnv;
const PRICE_WORDS = /x402|per call|USDC|\$0\.0|paid/i;

async function seedAdbe(db: D1Database): Promise<void> {
  await db.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')").bind(ADBE).run();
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
    .bind(ADBE)
    .run();
}

const get = (path: string, init?: RequestInit, e: typeof env = env) => app.fetch(new Request(`https://x${path}`, init), e);

async function mcp(body: unknown, e: typeof env = env): Promise<any> {
  const res = await app.fetch(
    new Request('https://x/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }),
    e
  );
  return res.json();
}

describe('the switch', () => {
  it('wrangler.jsonc deploys PAYMENTS "0": everything free', () => {
    expect(wranglerConfig as string).toMatch(/"PAYMENTS":\s*"0"/);
  });
});

describe('HTTP with payments off', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
    await seedAdbe(env.DB);
    facilitatorCalls.length = 0;
  });
  afterEach(() => {
    __resetGuardianForTest();
    __resetX402ForTest();
  });

  it('the four data routes answer without a payment and never call the facilitator', async () => {
    for (const path of ['/api/v1/token/ADBE', '/api/v1/token/ADBE/events?limit=10', '/api/v1/incidents?limit=10', '/api/v1/snapshot/ADBE?block=64000000']) {
      const res = await get(path);
      expect(res.status, path).not.toBe(402);
      expect(res.headers.get('PAYMENT-REQUIRED'), path).toBeNull();
    }
    const token = await get('/api/v1/token/ADBE');
    expect(token.status).toBe(200);
    expect(((await token.json()) as any).data.ticker).toBe('ADBE');
    expect(facilitatorCalls).toHaveLength(0);
  });

  it('they count against the per-IP limiter like every free route', async () => {
    const keys: string[] = [];
    const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
    const res = await get('/api/v1/token/ADBE', { headers: { 'cf-connecting-ip': '203.0.113.9' } }, { ...env, PUBLIC_LIMITER: limiter as never });
    expect(res.status).toBe(429);
    expect(keys).toEqual(['203.0.113.9']);
  });

  it('/.well-known/x402 is gone: nothing to pay for', async () => {
    const res = await get('/.well-known/x402');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toBe('pegproof takes no payments: every route is free.');
  });

  it('OpenAPI quotes no price and lists no 402', async () => {
    const text = await (await get('/openapi.json')).text();
    expect(text).not.toContain('x-payment-info');
    expect(text).not.toContain('"402"');
    expect(text).not.toMatch(PRICE_WORDS);
  });

  it('the agent registration says no x402 and no price', async () => {
    const text = await (await get('/.well-known/agent-registration.json')).text();
    expect(text).toContain('"x402Support":false');
    // ERC-8004 names the field itself; nothing else may mention payment.
    expect(text.replace('"x402Support":false', '')).not.toMatch(PRICE_WORDS);
  });

  it('/docs, /llms.txt and /privacy say free, state the limit and quote no price', async () => {
    for (const path of ['/docs', '/llms.txt', '/privacy']) {
      const text = await (await get(path)).text();
      expect(text, path).not.toMatch(/x402|per call|USDC|\$0\.0/i);
    }
    expect(await (await get('/docs')).text()).toContain('100 requests a minute');
  });
});

describe('MCP with payments off', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
    await seedAdbe(env.DB);
    facilitatorCalls.length = 0;
  });

  it('tools/list: no price, every tool idempotent; the instructions quote no price', async () => {
    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    expect(init.result.serverInfo.version).toBe('1.4.0');
    expect(init.result.instructions).not.toMatch(PRICE_WORDS);
    const list = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    for (const t of list.result.tools) {
      expect(t.description, t.name).not.toMatch(PRICE_WORDS);
      expect(t.annotations.idempotentHint, t.name).toBe(true);
    }
  });

  it('get_token_summary answers with the data and no payment', async () => {
    const res = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_token_summary', arguments: { token: 'ADBE' } } });
    expect(res.result.isError ?? false).toBe(false);
    expect(JSON.parse(res.result.content[0].text).data.ticker).toBe('ADBE');
    expect(facilitatorCalls).toHaveLength(0);
  });

  it('the server card lists every tool free and the description says free', async () => {
    const card = (await (await get('/.well-known/mcp.json')).json()) as any;
    expect(card.version).toBe('1.4.0');
    expect(card.description).not.toMatch(PRICE_WORDS);
    for (const t of card.tools) expect(t, t.name).toEqual({ name: t.name, paid: false });
  });
});
