import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { addressAnswer } from '../src/address.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { applySchema } from './helpers/d1-budget.js';
import golden from './fixtures/address-golden.json' with { type: 'json' };

// /v1/address and the MCP address tools are a published contract: the comparison site adds
// /v1/lookup beside them and must not change one byte of these answers. The fixture was written by
// scripts/golden-address.mts before that work started; rewrite it only for a deliberate change.

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const addresses = golden.addresses as Record<string, string>;
const findToken = golden.find_token as Record<string, string>;
const SAMPLE = Object.keys(addresses).filter((_, i) => i % 40 === 0);

async function callTool(name: string, args: unknown): Promise<any> {
  const res = await app.fetch(
    new Request('https://x/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
    env
  );
  return ((await res.json()) as any).result;
}

describe('address answers stay byte-identical', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('covers the registry, the catalogue, other issuers and an unknown address', () => {
    expect(Object.keys(addresses).length).toBeGreaterThan(300);
    expect(addresses['0x1111111111111111111111111111111111111111']).toContain('"status":"unknown"');
  });

  it('addressAnswer gives the recorded answer for every address', () => {
    for (const [address, answer] of Object.entries(addresses)) {
      expect(JSON.stringify(addressAnswer(address, null)), address).toBe(answer);
    }
  });

  it('GET /v1/address returns the recorded body, in either case of the address', async () => {
    for (const address of SAMPLE) {
      for (const param of [address, address.toUpperCase().replace('0X', '0x')]) {
        const res = await app.fetch(new Request(`https://x/v1/address/${param}`), env);
        expect(res.status).toBe(200);
        expect(await res.text(), param).toBe(addresses[address]);
      }
    }
  });

  it('check_address returns the recorded answer', async () => {
    for (const address of SAMPLE.slice(0, 3)) {
      const result = await callTool('check_address', { address });
      expect(result.content[0].text, address).toBe(addresses[address]);
    }
  });

  it('find_token returns the recorded matches', async () => {
    for (const [query, answer] of Object.entries(findToken)) {
      const result = await callTool('find_token', { query });
      expect(JSON.stringify(result.structuredContent), query).toBe(answer);
    }
  });
});
