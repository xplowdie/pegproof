import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { TOOLS, toolsFor } from '../src/mcp/tools.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

const TSLAX = 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB';
const TSLAON = 'KeGv7bsfR4MheC1CkmnAVceoApjrkvBhHYjWb67ondo';
const env = { ...rawEnv, PUBLIC_LIMITER: undefined, MCP_LIMITER: undefined } as typeof rawEnv;
const on = { ...env, SOL_DB: env.DB, SOLANA_PUBLIC: '1' } as typeof env;

async function rpc(e: typeof env, method: string, params?: Record<string, unknown>): Promise<any> {
  const res = await app.fetch(
    new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) }),
    e
  );
  return ((await res.json()) as any).result;
}
const find = async (query: string, e: typeof env = on) => (await rpc(e, 'tools/call', { name: 'find_token', arguments: { query } })).structuredContent;
const rowsOf = (matches: any[]) => matches.map((m) => `${m.issuer} ${m.ticker} ${m.chain}`);

describe('find_token with Solana on', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it("TSLA: each issuer's Solana token after its EVM rows, chain Solana with chain_id null, the mint as written", async () => {
    const { matches, total } = await find('TSLA');
    expect(rowsOf(matches)).toEqual([
      'robinhood TSLA Robinhood Chain',
      'ondo TSLAon Ethereum',
      'ondo TSLAon BNB Chain',
      'ondo TSLAon Robinhood Chain',
      'ondo TSLAon Solana',
      'xstocks TSLAx Ethereum',
      'xstocks TSLAx BNB Chain',
      'xstocks TSLAx Solana',
      'bstocks TSLAB BNB Chain',
    ]);
    expect(total).toBe(9);
    expect(matches.find((m: any) => m.chain === 'Solana' && m.issuer === 'xstocks')).toEqual({
      issuer: 'xstocks', issuer_name: 'xStocks', ticker: 'TSLAx', underlying: 'TSLA', name: 'Tesla xStock', address: TSLAX, chain_id: null, chain: 'Solana', supply_checked: false, look_alikes: [],
    });
    expect(matches.find((m: any) => m.chain === 'Solana' && m.issuer === 'ondo').address).toBe(TSLAON);
  });

  it("an issuer's own symbol finds its Solana token too; a company name finds both", async () => {
    expect(rowsOf((await find('TSLAx')).matches)).toEqual(['xstocks TSLAx Ethereum', 'xstocks TSLAx BNB Chain', 'xstocks TSLAx Solana']);
    expect(rowsOf((await find('Tesla')).matches)).toContain('ondo TSLAon Solana');
  });

  it('off, no Solana row; on or off, find_token reads no database', async () => {
    const off = await find('TSLA', env);
    expect(off.matches.some((m: any) => m.chain === 'Solana')).toBe(false);
    expect(off.total).toBe(7);
    const { proxy, counts } = budgetDb(env.DB);
    await find('TSLA', { ...on, DB: proxy, SOL_DB: proxy } as typeof env);
    // The one statement is the usage count's write (as mcp-free-tools.test.ts); nothing is read.
    expect(counts.statements).toBe(1);
  });

  it('while Solana is listed, find_token, check_address and list_address_issuers name get_solana_token, and get_solana_token names find_token', async () => {
    const listed = (await rpc(on, 'tools/list')).tools as { name: string; description: string }[];
    const d = (n: string) => listed.find((t) => t.name === n)!.description;
    expect(d('find_token')).toContain('get_solana_token');
    expect(d('find_token')).toContain('Solana');
    expect(d('check_address')).toContain('get_solana_token');
    expect(d('list_address_issuers')).toContain('get_solana_token');
    expect(d('get_solana_token')).toContain('find_token');
    // Off, nothing names a tool that is not listed.
    const offList = (await rpc(env, 'tools/list')).tools as { name: string; description: string }[];
    for (const t of offList) expect(t.description, t.name).not.toContain('get_solana');
    expect(toolsFor(false).map((t) => t.description)).toEqual(TOOLS.filter((t) => !t.name.startsWith('get_solana')).map((t) => t.description));
  });
});
