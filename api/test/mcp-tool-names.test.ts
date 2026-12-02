import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { __resetX402ForTest } from '../src/x402-gate.js';
import { LEGACY_TOOL_NAMES, TOOLS } from '../src/mcp/tools.js';
import { applySchema } from './helpers/d1-budget.js';

// Glama's tool-definition score (2026-11-17): naming 3/5, the names mixed verb_noun (check_address,
// find_token) with bare nouns (token_summary, incidents); disambiguation 3/5, the free address check
// and the paid summary both opened on "check a token before buying it". Each tool now says what it is
// for, and the tools that overlap name each other.

const env = { ...rawEnv, PAY_TO_ADDRESS: '0x000000000000000000000000000000000000dEaD', PUBLIC_LIMITER: undefined };

async function rpc(method: string, params?: Record<string, unknown>): Promise<any> {
  const res = await app.fetch(
    new Request('https://x/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    }),
    env
  );
  return ((await res.json()) as any).result;
}

const firstSentence = (text: string) => text.split(/(?<=[.:?])\s/)[0]!;
const byName = (name: string) => TOOLS.find((t) => t.name === name)!;

describe('MCP tool names and descriptions', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    __resetX402ForTest();
    await applySchema(env.DB);
  });

  it('every name is verb_noun, with one of four verbs', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(['check_address', 'list_address_issuers', 'find_token', 'get_solana_powers', 'get_solana_token', 'get_token_summary', 'list_token_events', 'list_incidents', 'get_token_snapshot']);
    for (const t of TOOLS) expect(t.name).toMatch(/^(check|find|get|list)_[a-z]+(_[a-z]+)*$/);
  });

  it("every title starts with its name's verb", () => {
    for (const t of TOOLS) expect(t.title.split(' ')[0]!.toLowerCase(), t.name).toBe(t.name.split('_')[0]);
  });

  it('each description opens on its own job; only check_address opens on checking', () => {
    const firsts = TOOLS.map((t) => firstSentence(t.description));
    expect(new Set(firsts).size).toBe(TOOLS.length);
    for (const t of TOOLS) {
      if (t.name === 'check_address') expect(firstSentence(t.description), t.name).toMatch(/^Check\b/);
      else expect(firstSentence(t.description), t.name).not.toMatch(/^Check\b/);
    }
  });

  it('the tools that overlap name each other', () => {
    expect(byName('check_address').description).toContain('get_token_summary');
    expect(byName('find_token').description).toContain('check_address');
    expect(byName('check_address').description).toContain('list_address_issuers');
    expect(byName('list_address_issuers').description).toContain('check_address');
    expect(byName('get_token_summary').description).toContain('check_address');
    expect(byName('list_token_events').description).toContain('get_token_summary');
    expect(byName('list_incidents').description).toContain('get_token_summary');
    expect(byName('get_token_snapshot').description).toContain('get_token_summary');
    expect(byName('get_solana_powers').description).toContain('get_solana_token');
    expect(byName('get_solana_token').description).toContain('get_solana_powers');
    expect(byName('get_solana_token').description).toContain('check_address');
  });

  it('the old names still answer tools/call as the new tool does; tools/list shows only the new names', async () => {
    expect(LEGACY_TOOL_NAMES).toEqual({
      token_summary: 'get_token_summary',
      token_events: 'list_token_events',
      incidents: 'list_incidents',
      token_snapshot: 'get_token_snapshot',
    });
    const args: Record<string, Record<string, unknown>> = {
      token_summary: { token: 'ADBE' },
      token_events: { token: 'ADBE' },
      incidents: {},
      token_snapshot: { token: 'ADBE', block: 64000000 },
    };
    for (const [old, now] of Object.entries(LEGACY_TOOL_NAMES)) {
      const before = await rpc('tools/call', { name: old, arguments: args[old] });
      const after = await rpc('tools/call', { name: now, arguments: args[old] });
      // Unpaid, both are the payment terms, for the new name's resource.
      expect(before, old).toEqual(after);
      expect(after.structuredContent.resource.url, now).toBe(`https://pegproof.com/mcp#${now}`);
    }
    const listed = (await rpc('tools/list')).tools.map((t: any) => t.name);
    for (const old of Object.keys(LEGACY_TOOL_NAMES)) expect(listed).not.toContain(old);
  });

  it('an unknown name is still refused', async () => {
    const res = await app.fetch(
      new Request('https://x/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'summary', arguments: {} } }),
      }),
      env
    );
    expect(((await res.json()) as any).error.message).toBe('Unknown tool: summary');
  });
});
