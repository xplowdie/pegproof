import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { openApi, llmsTxt } from '../src/discovery.js';
import { renderDocsPage } from '../src/docs.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { XSTOCKS, ONDO } from './helpers/solana-summaries.js';
import { applySchema as applySolanaSchema } from '../../solana/test/helpers/schema.js';

const AAPLX = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';

async function seed() {
  __resetGuardianForTest();
  await applySchema(env.DB);
  await applySolanaSchema(env.DB);
  for (const s of [XSTOCKS, ONDO]) await env.DB.prepare('INSERT OR REPLACE INTO sol_summary (issuer, json, built_at) VALUES (?, ?, ?)').bind(s.issuer, JSON.stringify(s), s.read_at).run();
  const powers = { mint: AAPLX, program: 'token-2022', decimals: 8, supply: null, mint_authority: '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj', permanent_delegate: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', multiplier: '1.0032690125398187', new_multiplier: '1.0038023030588032', new_multiplier_at: 1794447000, symbol: 'AAPLx' };
  await env.DB.prepare("INSERT OR REPLACE INTO sol_state (mint, issuer, symbol, powers_json, slot, read_at) VALUES (?, 'xstocks', 'AAPLx', ?, 476000000, '2026-12-01T18:00:00.000Z')").bind(AAPLX, JSON.stringify(powers)).run();
  await env.DB.prepare("INSERT OR REPLACE INTO sol_supply (mint, supply, slot, read_at) VALUES (?, '15376030402466', 476000000, '2026-12-01T18:00:00.000Z')").bind(AAPLX).run();
  await env.DB.prepare("INSERT OR REPLACE INTO sol_meta (key, value) VALUES ('last_read_at', '2026-12-01T19:30:00.000Z'), ('last_read_slot', '476009000')").run();
}

const on = () => ({ ...env, SOL_DB: env.DB, SOLANA_PUBLIC: '1' }) as typeof env;
const get = (path: string, e: typeof env = env) => app.fetch(new Request(`https://x${path}`), e);

describe('Solana on pegproof', () => {
  beforeEach(seed);

  it('/xstocks has no On Solana when SOLANA_PUBLIC is off and reads no Solana database', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/xstocks', { ...env, SOL_DB: proxy, SOLANA_PUBLIC: '0' } as typeof env);
    expect(await res.text()).not.toContain('On Solana');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(counts.statements).toBe(0);
  });

  it('/xstocks has On Solana after who controls when on, with one statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/xstocks', { ...env, SOL_DB: proxy, SOLANA_PUBLIC: '1' } as typeof env);
    const html = await res.text();
    expect(html).toContain('On Solana');
    expect(html.indexOf('On Solana')).toBeLessThan(html.indexOf('>Checks<'));
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(counts.statements).toBe(1);
  });

  it('/ondo shows Ondo’s summary', async () => {
    expect(await (await get('/ondo', on())).text()).toContain('1 of 484 (USDon)');
  });

  it('/v1/solana gives both summaries when on and 503 when off', async () => {
    const res = await get('/v1/solana', on());
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.xstocks.tokens).toBe(1520);
    expect(body.ondo.tokens).toBe(484);
    // The site's cache keeps the 200 for this URL; the switch changes only with a deploy.
    await caches.default.delete('https://x/v1/solana');
    expect((await get('/v1/solana', { ...env, SOLANA_PUBLIC: '0' } as typeof env)).status).toBe(503);
  });

  it('/v1/solana/:mint: 400 for a malformed id, 404 for an unknown one, 200 with the state and the multiplier in force for AAPLx', async () => {
    expect((await get('/v1/solana/abc', on())).status).toBe(400);
    expect((await get('/v1/solana/So11111111111111111111111111111111111111112', on())).status).toBe(404);
    const res = await get(`/v1/solana/${AAPLX}`, on());
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const body = await res.json<any>();
    expect(body).toMatchObject({ mint: AAPLX, issuer: 'xstocks', symbol: 'AAPLx', supply: '15376030402466', multiplier_now: '1.0038023030588032', uses: [], changes: [] });
    // The last read of every mint, not when this mint's powers last changed.
    expect(body).toMatchObject({ last_read_at: '2026-12-01T19:30:00.000Z', last_read_slot: 476009000, state_since_slot: 476000000 });
    expect(body.read_at).toBeUndefined();
    expect(body.state.permanent_delegate).toBe('5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq');
  });

  it('a broken Solana database leaves /xstocks without the section and answers 503 on /v1/solana', async () => {
    await env.DB.prepare('DROP TABLE sol_summary').run();
    await env.DB.prepare('DROP TABLE sol_state').run();
    const page = await get('/xstocks', on());
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('On Solana');
    expect((await get('/v1/solana', on())).status).toBe(503);
    expect((await get(`/v1/solana/${AAPLX}`, on())).status).toBe(503);
  });

  it('docs, openapi.json and llms.txt list /v1/solana only when on', () => {
    expect(JSON.stringify(openApi(false, false))).not.toContain('/v1/solana');
    expect(Object.keys((openApi(false, true) as any).paths)).toEqual(expect.arrayContaining(['/v1/solana', '/v1/solana/{mint}']));
    expect(llmsTxt(false)).not.toContain('/v1/solana');
    expect(llmsTxt(true)).toContain('/v1/solana');
    expect(renderDocsPage(false)).not.toContain('/v1/solana');
    expect(renderDocsPage(true)).toContain('<code>GET /v1/solana/{mint}</code>');
  });
});
