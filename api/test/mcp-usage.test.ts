import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { __resetX402ForTest } from '../src/x402-gate.js';
import { applySchema } from './helpers/d1-budget.js';
import { PAYER, mockSettle, mockVerify, paymentPayload, resetFacilitatorMock } from './helpers/x402.js';

// Daily use counts: method, tool, declared client name, user-agent product and outcome, with a count.
// No wallet, no argument, no IP.

const PAY_TO = '0x000000000000000000000000000000000000dEaD';
const TX = '0x' + '5e'.repeat(32);
const env = { ...rawEnv, PAY_TO_ADDRESS: PAY_TO, PUBLIC_LIMITER: undefined };
const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const UA = 'agent-x/1.2 (linux; +https://agent.example)';
const TODAY = () => new Date().toISOString().slice(0, 10);

async function post(body: unknown, headers: Record<string, string> = {}, e: typeof env = env): Promise<Response> {
  return await app.fetch(
    new Request('https://x/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA, 'cf-connecting-ip': '203.0.113.7', ...headers },
      body: JSON.stringify(body),
    }),
    e
  );
}
const errors = async () =>
  ((await env.DB.prepare('SELECT day, tool, client, reason, n FROM mcp_errors ORDER BY tool, reason').all()).results ?? []) as any[];
const rows = async () =>
  ((await env.DB.prepare('SELECT day, method, tool, client, ua, outcome, n FROM mcp_usage ORDER BY method, tool, outcome').all()).results ?? []) as any[];

describe('MCP usage counts', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    __resetX402ForTest();
    resetFacilitatorMock();
    await applySchema(env.DB);
    await env.DB.exec('DELETE FROM mcp_usage');
    await env.DB.exec('DELETE FROM mcp_errors');
  });

  it('initialize, tools/list and two check_address calls make three rows with the right counts', async () => {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'agent-x', version: '1' } } });
    const session = { 'Mcp-Session-Id': init.headers.get('Mcp-Session-Id')! };
    await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
    for (const id of [3, 4]) await post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'check_address', arguments: { address: ADBE } } }, session);
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
    expect(await rows()).toEqual([
      { day: TODAY(), method: 'initialize', tool: '', client: 'agent-x', ua: 'agent-x/1.2', outcome: 'free', n: 1 },
      { day: TODAY(), method: 'tools/call', tool: 'check_address', client: 'agent-x', ua: 'agent-x/1.2', outcome: 'free', n: 2 },
      { day: TODAY(), method: 'tools/list', tool: '', client: 'agent-x', ua: 'agent-x/1.2', outcome: 'free', n: 1 },
    ]);
  });

  it('a paid call counts challenged, then settled', async () => {
    const challenge = (await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_incidents', arguments: {} } })).json()) as any;
    mockVerify(() => ({ isValid: true, payer: PAYER }));
    mockSettle((body) => ({ success: true, transaction: TX, network: body.paymentRequirements.network, payer: PAYER }));
    const accepted = challenge.result.structuredContent.accepts[0];
    await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_incidents', arguments: {}, _meta: { 'x402/payment': paymentPayload(accepted) } } });
    expect((await rows()).map((r) => [r.tool, r.outcome, r.n])).toEqual([
      ['list_incidents', 'challenged', 1],
      ['list_incidents', 'settled', 1],
    ]);
  });

  it('a call without a session is counted under client (none); a call with a bad input under error', async () => {
    await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_address', arguments: { address: 'nope' } } }, { 'User-Agent': '' });
    expect(await rows()).toEqual([{ day: TODAY(), method: 'tools/call', tool: 'check_address', client: '(none)', ua: '', outcome: 'error', n: 1 }]);
  });

  it('stores no IP, wallet or argument', async () => {
    await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_address', arguments: { address: ADBE } } });
    const cols = ((await env.DB.prepare('PRAGMA table_info(mcp_usage)').all()).results ?? []).map((c: any) => c.name);
    expect(cols).toEqual(['day', 'method', 'tool', 'client', 'ua', 'outcome', 'n']);
    expect(await rows()).toHaveLength(1);
    const stored = JSON.stringify(await rows());
    for (const secret of ['203.0.113.7', ADBE, PAYER]) expect(stored).not.toContain(secret);
  });

  it('a failing count never fails the answer', async () => {
    let attempted = false;
    const broken = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare')
          return (sql: string) => {
            if (sql.includes('mcp_usage')) {
              attempted = true;
              throw new Error('D1 down');
            }
            return (target as any).prepare(sql);
          };
        return Reflect.get(target, prop, receiver);
      },
    }) as D1Database;
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_token', arguments: { query: 'NVDA' } } }, {}, { ...env, DB: broken });
    expect(((await res.json()) as any).result.structuredContent.matches[0].ticker).toBe('NVDA');
    expect(attempted).toBe(true);
  });

  it('an error also records why, by tool and client: invalid input, not found, unavailable', async () => {
    const call = (id: number, name: string, args: Record<string, unknown>, e: typeof env = env) =>
      post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, {}, e);
    await call(1, 'check_address', { address: 'nope' });
    await call(2, 'find_token', { query: '' });
    await call(3, 'get_token_summary', { token: 'not a token!' });
    await call(4, 'get_token_summary', { token: 'ZZZZZQ' });
    await call(5, 'list_incidents', {}, { ...env, PAY_TO_ADDRESS: undefined } as typeof env);
    await call(6, 'check_address', { address: ADBE });
    expect(await errors()).toEqual([
      { day: TODAY(), tool: 'check_address', client: '(none)', reason: 'invalid_input', n: 1 },
      { day: TODAY(), tool: 'find_token', client: '(none)', reason: 'invalid_input', n: 1 },
      { day: TODAY(), tool: 'get_token_summary', client: '(none)', reason: 'invalid_input', n: 1 },
      { day: TODAY(), tool: 'get_token_summary', client: '(none)', reason: 'not_found', n: 1 },
      { day: TODAY(), tool: 'list_incidents', client: '(none)', reason: 'unavailable', n: 1 },
    ]);
    expect((await rows()).filter((r) => r.outcome === 'error').reduce((a, r) => a + r.n, 0)).toBe(5);
  });

  it('a tool that throws records internal', async () => {
    const broken = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare')
          return (sql: string) => {
            if (sql.includes('robinhood_list_check')) throw new Error('D1 down');
            return (target as any).prepare(sql);
          };
        return Reflect.get(target, prop, receiver);
      },
    }) as D1Database;
    await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_address', arguments: { address: ADBE } } }, {}, { ...env, DB: broken });
    expect((await errors()).map((r) => [r.tool, r.reason, r.n])).toEqual([['check_address', 'internal', 1]]);
  });

  it('stores no argument with a reason, and nothing for calls that did not fail', async () => {
    await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_token', arguments: { query: 'NVDA' } } });
    await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_address', arguments: { address: '0x' + 'ab'.repeat(19) } } });
    const cols = ((await env.DB.prepare('PRAGMA table_info(mcp_errors)').all()).results ?? []).map((c: any) => c.name);
    expect(cols).toEqual(['day', 'tool', 'client', 'reason', 'n']);
    expect(await errors()).toHaveLength(1);
    expect(JSON.stringify(await errors())).not.toContain('ab'.repeat(19));
  });
});
