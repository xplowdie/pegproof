import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { ISSUER_FACTS, MARKET_VALUES } from '../src/curated.gen.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { RECORD } from './helpers/control-record.js';
import { ISSUER_LISTS_AS_OF } from '../src/issuer-lists.gen.js';

describe('GET /v1/issuers', () => {
  beforeEach(async () => applySchema(env.DB));

  it('the five issuers in value order, each with its value and source, pills with their as-of, and facts day; one statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/v1/issuers'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const body = (await res.json()) as any;
    expect(body.issuers.map((i: any) => i.id)).toEqual(['bstocks', 'xstocks', 'ondo', 'robinhood', 'coinbase']);
    const ondo = body.issuers.find((i: any) => i.id === 'ondo');
    expect(ondo.value).toBe(MARKET_VALUES.values.ondo);
    expect(ondo.value_source).toEqual({ source: 'CoinGecko', url: MARKET_VALUES.source_url, data_time: MARKET_VALUES.data_time, checked_by_pegproof: false });
    expect(Object.keys(ondo.pills)).toEqual(['supply', 'minters', 'multiplier', 'token_list', 'issuer_actions']);
    const ondoRead = ISSUER_FACTS.find((f) => f.issuer === 'ondo')!.read_on;
    // A placeholder pill is as of the list copy (comparison.ts placeholderPills), not the facts' read day; the two were
    // the same day until the 2026-12-02 copy.
    expect(ondo.pills.supply).toEqual({ state: 'grey', red: 0, open: 0, checked: 0, total: 0, as_of: { kind: 'facts', day: ISSUER_LISTS_AS_OF.ondo } });
    expect(ondo.facts_read_on).toBe(ondoRead);
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(20);
  });

  it('with B20 off: no Coinbase value and no Coinbase figure', async () => {
    const body = (await (await app.fetch(new Request('https://x/v1/issuers'), env)).json()) as any;
    const cb = body.issuers.find((i: any) => i.id === 'coinbase');
    expect(cb.value).toBeNull();
    expect(cb.pills.supply.state).toBe('grey');
    expect(JSON.stringify(cb)).not.toMatch(/0xb2/);
  });
});

describe("/v1/issuers carries Robinhood's record of use", () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    const time = new Date(Date.now() - 5 * 60_000).toISOString();
    const s = { as_of_time: time, as_of_block: 110_200_000, last_event_block: 110_200_000, tokens: [], control: RECORD };
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
  });

  it("Robinhood's entry is the record as the collector read it; every other issuer's is null, Coinbase's with the switch off", async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const body = (await (await app.fetch(new Request('https://x/v1/issuers'), { ...env, DB: proxy })).json()) as any;
    const rh = body.issuers.find((i: any) => i.id === 'robinhood');
    expect(rh.record_of_use.blocked.addresses).toBe(178);
    expect(rh.record_of_use).toEqual(RECORD);
    for (const i of body.issuers.filter((x: any) => x.id !== 'robinhood')) expect(i.record_of_use, i.id).toBeNull();
    expect(counts.statements).toBe(1);
  });

  it('before the collector reads it, Robinhood\'s is null too', async () => {
    await env.DB.prepare('DELETE FROM public_site_snapshot').run();
    const body = (await (await app.fetch(new Request('https://x/v1/issuers'), env)).json()) as any;
    expect(body.issuers.find((i: any) => i.id === 'robinhood').record_of_use).toBeNull();
  });
});
