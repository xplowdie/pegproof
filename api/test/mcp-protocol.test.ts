import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { GUARDIAN_ROWS_PER_MINUTE, __resetGuardianForTest, recordRowsRead } from '../src/guardian.js';
import { applySchema } from './helpers/d1-budget.js';
import { MCP_PROTOCOL_VERSIONS, MCP_SERVER_VERSION, decodeSession, encodeSession } from '../src/mcp/protocol.js';

// The MCP endpoint: JSON-RPC over Streamable HTTP, stateless, JSON responses only. Every answer to
// a malformed request is a JSON-RPC error, never a 500.

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };

async function post(body: unknown, headers: Record<string, string> = {}, raw?: string): Promise<Response> {
  return await app.fetch(
    new Request('https://x/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: raw ?? JSON.stringify(body),
    }),
    env
  );
}

const mcpRequest = () =>
  new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });

const initialize = (protocolVersion: string, name = 'test-agent') =>
  post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name, version: '1.0.0' } } });

describe('MCP endpoint', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
    await env.DB.exec('DELETE FROM mcp_usage');
  });

  it('initialize negotiates the version', async () => {
    expect(MCP_PROTOCOL_VERSIONS[0]).toBe('2025-11-25');
    const known = await initialize('2025-06-18');
    expect(known.status).toBe(200);
    expect(known.headers.get('Content-Type')).toMatch(/^application\/json/);
    const body = (await known.json()) as any;
    expect(body).toMatchObject({ jsonrpc: '2.0', id: 1 });
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.serverInfo).toEqual({ name: 'pegproof', title: 'pegproof', version: MCP_SERVER_VERSION });
    expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(typeof body.result.instructions).toBe('string');
    expect(decodeSession(known.headers.get('Mcp-Session-Id') ?? undefined)).toBe('test-agent');

    const unknown = (await (await initialize('1999-01-01')).json()) as any;
    expect(unknown.result.protocolVersion).toBe('2025-11-25');
  });

  it('a session id round-trips the client name in visible ASCII', () => {
    const id = encodeSession('Agent ✓ with a very long name that goes on and on past sixty-four characters for sure');
    expect(id).toMatch(/^v1\.[\x21-\x7e]+$/);
    expect(decodeSession(id)).toBe('Agent ✓ with a very long name that goes on and on past sixty-four characters for sure'.slice(0, 64));
    expect(decodeSession(undefined)).toBeNull();
    expect(decodeSession('garbage')).toBeNull();
    expect(decodeSession('v1.!!!')).toBeNull();
  });

  it('notifications and client responses get 202 with no body', async () => {
    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe('');
    const reply = await post({ jsonrpc: '2.0', id: 7, result: {} });
    expect(reply.status).toBe(202);
  });

  it('ping answers {}', async () => {
    const body = (await (await post({ jsonrpc: '2.0', id: 2, method: 'ping' })).json()) as any;
    expect(body).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
  });

  it('unknown method is -32601', async () => {
    const body = (await (await post({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).json()) as any;
    expect(body.error.code).toBe(-32601);
    expect(body.id).toBe(3);
  });

  it('tools/call of an unknown tool is -32602', async () => {
    const body = (await (await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } })).json()) as any;
    expect(body.error.code).toBe(-32602);
  });

  it('malformed requests are JSON-RPC errors with a 4xx status, never a 500', async () => {
    const cases: Array<[string, number]> = [
      ['{not json', -32700],
      ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', -32600],
      ['{"id":1,"method":"ping"}', -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(70 * 1024) } }), -32600],
    ];
    for (const [raw, code] of cases) {
      const res = await post(undefined, {}, raw);
      expect(res.status, raw.slice(0, 30)).toBe(raw.length > 64 * 1024 ? 413 : 400);
      const body = (await res.json()) as any;
      expect(body.error.code, raw.slice(0, 30)).toBe(code);
      expect(body.jsonrpc).toBe('2.0');
    }
  });

  // A large body must never be buffered whole: an isolate holding two 100 MB bodies runs out of memory
  // and takes every in-flight request with it.
  function countingBody(total: number, chunk = 16 * 1024) {
    const state = { pulled: 0 };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled >= total) return controller.close();
        state.pulled += chunk;
        controller.enqueue(new Uint8Array(chunk).fill(0x20));
      },
    });
    return { stream, state };
  }

  it('a declared Content-Length over 64 KB is refused before the body is read', async () => {
    const { stream, state } = countingBody(1_000_000);
    const res = await app.fetch(
      new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': '1000000' }, body: stream }),
      env
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error.code).toBe(-32600);
    expect(state.pulled).toBeLessThanOrEqual(64 * 1024);
  });

  it('a body without Content-Length is read only up to the cap', async () => {
    const { stream, state } = countingBody(1_000_000);
    const res = await app.fetch(new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stream }), env);
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error.code).toBe(-32600);
    expect(state.pulled).toBeLessThan(200_000);
  });

  it('an id that is not a string or a number is refused before anything runs', async () => {
    for (const id of [null, { seq: 1 }, true]) {
      const res = await post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'find_token', arguments: { query: 'NVDA' } } });
      expect(res.status, JSON.stringify(id)).toBe(400);
      const body = (await res.json()) as any;
      expect(body.error.code, JSON.stringify(id)).toBe(-32600);
      expect(body.result, JSON.stringify(id)).toBeUndefined();
    }
    const counted = (await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_usage').first()) as any;
    expect(counted.n).toBe(0);
  });

  it('a message with an id but neither a method nor a result is -32600, answered under its id', async () => {
    for (const msg of [{ jsonrpc: '2.0', id: 7 }, { jsonrpc: '2.0', id: 7, method: 5 }]) {
      const res = await post(msg);
      expect(res.status, JSON.stringify(msg)).toBe(400);
      expect((await res.json()) as any, JSON.stringify(msg)).toMatchObject({ id: 7, error: { code: -32600 } });
    }
  });

  it('GET and DELETE /mcp are 405 with Allow: POST, OPTIONS', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await app.fetch(new Request('https://x/mcp', { method }), env);
      expect(res.status, method).toBe(405);
      expect(res.headers.get('Allow'), method).toBe('POST, OPTIONS');
    }
  });

  it('OPTIONS /mcp is a CORS preflight, and POST answers are readable cross-origin', async () => {
    const pre = await app.fetch(new Request('https://x/mcp', { method: 'OPTIONS' }), env);
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(pre.headers.get('Access-Control-Allow-Methods')).toBe('POST');
    expect(pre.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
    expect(pre.headers.get('Access-Control-Expose-Headers')).toBe('Mcp-Session-Id, Retry-After');
    const res = await initialize('2025-06-18');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Expose-Headers')).toBe('Mcp-Session-Id, Retry-After');
  });

  // The kill switch, the rows-read guardian and the per-IP limiter answer before the MCP app; a
  // browser-hosted agent must still read the status and Retry-After, not an opaque CORS error.
  it('a 503 or 429 from the middleware in front of /mcp is readable cross-origin, with Retry-After', async () => {
    const refusals: Array<[string, () => Promise<Response>, number]> = [
      ['kill switch', async () => app.fetch(mcpRequest(), { ...env, PUBLIC_ENABLED: '0' }), 503],
      ['limiter', async () => app.fetch(mcpRequest(), { ...env, MCP_LIMITER: { limit: async () => ({ success: false }) } } as any), 429],
      ['guardian', async () => (recordRowsRead(GUARDIAN_ROWS_PER_MINUTE + 1), app.fetch(mcpRequest(), env)), 503],
    ];
    for (const [label, send, status] of refusals) {
      __resetGuardianForTest();
      const res = await send();
      expect(res.status, label).toBe(status);
      expect(res.headers.get('Retry-After'), label).not.toBeNull();
      expect(res.headers.get('Access-Control-Allow-Origin'), label).toBe('*');
      expect(res.headers.get('Access-Control-Expose-Headers'), label).toBe('Mcp-Session-Id, Retry-After');
    }
    __resetGuardianForTest();
  });

  // Calls from claude.ai reach /mcp from a few Anthropic addresses, so the site's per-IP budget would be
  // one budget for every Claude user of the listed connector. /mcp counts
  // under its own, larger MCP_LIMITER; without that binding it falls back to PUBLIC_LIMITER, never to none.
  it('/mcp counts under MCP_LIMITER and the site under PUBLIC_LIMITER; without MCP_LIMITER, /mcp falls back to PUBLIC_LIMITER', async () => {
    const refuse = { limit: async () => ({ success: false }) };
    const allow = { limit: async () => ({ success: true }) };
    expect((await app.fetch(mcpRequest(), { ...env, PUBLIC_LIMITER: refuse, MCP_LIMITER: allow } as any)).status).toBe(200);
    expect((await app.fetch(mcpRequest(), { ...env, PUBLIC_LIMITER: allow, MCP_LIMITER: refuse } as any)).status).toBe(429);
    expect((await app.fetch(mcpRequest(), { ...env, PUBLIC_LIMITER: refuse, MCP_LIMITER: undefined } as any)).status).toBe(429);
    expect((await app.fetch(new Request('https://x/docs'), { ...env, PUBLIC_LIMITER: refuse, MCP_LIMITER: allow } as any)).status).toBe(429);
  });

  it('a request without a session works', async () => {
    const body = (await (await post({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).json()) as any;
    expect(Array.isArray(body.result.tools)).toBe(true);
  });
});
