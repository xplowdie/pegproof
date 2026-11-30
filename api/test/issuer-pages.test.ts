import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { ISSUER_FACTS } from '../src/curated.gen.js';
import { validateIssuerFacts } from '../src/issuer-facts.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { REGISTRY } from '../src/registry.gen.js';
import { readSiteControl, type ControlRecordJson } from '../src/reads.js';
import { RECORD } from './helpers/control-record.js';
import { renderBlockedPage } from '../src/render/issuer-answers.js';

const get = async (path: string, e: Record<string, unknown> = env) => app.fetch(new Request(`https://x${path}`), e as typeof env);

describe('issuer pages', () => {
  beforeEach(async () => applySchema(env.DB));

  for (const id of ['ondo', 'xstocks', 'bstocks'] as const) {
    it(`/${id}: facts with their day and sources, the reserves line, grey pills`, async () => {
      const res = await get(`/${id}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      const facts = ISSUER_FACTS.find((f) => f.issuer === id)!;
      expect(html).toContain(`Facts read on ${facts.read_on}`);
      // Where the five answers exist, their sources replace the old minting line's.
      if (facts.answers) expect(html).toContain(`href="${facts.answers.create.sources[0]!.url}"`);
      else expect(html).toContain(`href="${facts.minting.source}"`);
      expect(html).toContain('pegproof sees issuance on-chain, not shares held by a custodian.');
      expect(html).toContain('class="ck st-unchecked"');
      expect(html).not.toContain('class="ck st-adds"');
      expect(html).not.toMatch(/official/i);
    });
  }

  it('/ondo and /xstocks give the counts read per chain, with the block', async () => {
    const ondo = await (await get('/ondo')).text();
    expect(ondo).toMatch(/Ethereum: [\d,]+ tokens on the issuer&#39;s list, [\d,]+ with supply above zero, read at block [\d,]+/);
    expect(ondo).toMatch(/BNB Chain: [\d,]+ tokens on the issuer&#39;s list/);
  });

  it("fix pass: bStocks' freeze and multiplier answers come from verified code, never from what a function name suggests", () => {
    const b = ISSUER_FACTS.find((f) => f.issuer === 'bstocks')!.answers!;
    // What the contracts can do is stated only with their verified source cited (BscScan's code tab, exact match).
    for (const q of ['freeze', 'multiplier'] as const) {
      expect(b[q].possible, q).toBe(true);
      expect(b[q].sources.some((s) => s.url.endsWith('#code')), q).toBe(true);
    }
    expect(b.freeze.text).toContain('PauseManager');
    expect(b.freeze.text).toContain('Compliance');
    expect(b.multiplier.text).toContain('setUIMultiplier');
  });

  it('/bstocks says its contracts were found on chain, not on an issuer list, with the method and the read date', async () => {
    const html = await (await get('/bstocks')).text();
    const b = ISSUER_FACTS.find((f) => f.issuer === 'bstocks')!.found_on_chain!;
    expect(html).toContain('Contracts found on chain, not on an issuer list');
    expect(html).toContain(`${b.tokens} tokens on BNB Chain, read on ${b.read_on} at block ${b.block.toLocaleString('en-US')}`);
    expect(html).toContain(b.method.replace(/'/g, '&#39;'));
  });

  it('/bstocks shows the open question and what pegproof did', async () => {
    const html = await (await get('/bstocks')).text();
    expect(html).toContain('Open question: No address list published by the issuer');
    expect(html).toContain('Searched binance.com for a published bStocks address list');
  });

  it('/coinbase with the B20 switch off: the B20 page text, grey pills, no figures', async () => {
    const res = await get('/coinbase');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>pegproof — Coinbase stock tokens on Base</title>');
    expect(html).toContain('class="ck st-unchecked"');
    expect(html).not.toMatch(/tokens on the issuer&#39;s list/);
  });

  it('/b20 moves to /coinbase for good', async () => {
    const res = await get('/b20');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/coinbase');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
  });
});

async function seedSnapshot(control?: ControlRecordJson) {
  const time = new Date(Date.now() - 5 * 60_000).toISOString();
  const snap = { as_of_time: time, as_of_block: 110_200_000, last_event_block: 110_200_000, tokens: [], history: { total: 203, match: 203, mismatch: 0, ledger_behind: 0, checked_at: time }, ...(control ? { control: { ...control, read_at: time, burns: { ...control.burns, counted_at: time } } } : {}) };
  await env.DB.prepare('INSERT OR REPLACE INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(snap), time, snap.as_of_block).run();
  await env.DB.prepare("INSERT OR REPLACE INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
}

describe('every issuer page opens with its five answers', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    await seedSnapshot();
  });

  const NAMES = { robinhood: 'Robinhood', coinbase: 'Coinbase', ondo: 'Ondo Global Markets', xstocks: 'xStocks', bstocks: 'bStocks' } as const;
  for (const id of ['robinhood', 'coinbase', 'ondo', 'xstocks', 'bstocks'] as const) {
    it(`/${id}: the head first, one h1, then the five questions`, async () => {
      const res = await get(`/${id}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      const main = html.slice(html.indexOf('<main'));
      expect(main.indexOf('class="ctl-ihead"'), id).toBeGreaterThan(-1);
      expect(main.indexOf('class="ctl-ihead"'), id).toBeLessThan(main.indexOf('</h1>'));
      expect(html.match(/<h1\b/g)!.length, id).toBe(1);
      expect(html, id).toContain(`<h1>${NAMES[id]}</h1>`);
      // /coinbase with B20 off keeps the question wording (its B20 page).
      const labels = html.includes('class="ct-large"') ? ['Who mints', 'Code change', 'Freeze', 'Multiplier', 'Supply'] : ['Who can create tokens?', 'Can the contract be changed?', 'Can tokens be frozen or taken?', 'Who sets the multiplier?', 'Does supply match history?'];
      for (const q of labels) expect(html, `${id} ${q}`).toContain(q);
    });
  }

  it("/robinhood keeps today's content, the address check above the answers", async () => {
    const html = await (await get('/robinhood')).text();
    const block = html.indexOf('<section id="control"');
    expect(block).toBeGreaterThan(-1);
    expect(html.indexOf('id="check"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="check"')).toBeLessThan(block);
    expect(html).toContain('203 of 203 tokens match every mint and burn, checked every 10 minutes');
    expect(html).toContain(`Robinhood Chain, ${REGISTRY.length} stock tokens, checked every 10 minutes`);
  });

  it('/robinhood: check an address, who controls and how we know, the keys, value and movers open, the largest tokens, what happened; On this page links them', async () => {
    const html = await (await get('/robinhood')).text();
    const at = (s: string) => html.indexOf(s);
    const order = ['id="check"', '<section id="control"', 'id="power-h"', 'id="how-we-know"', 'id="total-value"', 'id="all-tokens"', 'id="happened"'].map(at);
    expect(order.every((v, i) => v > -1 && (i === 0 || v > order[i - 1]!)), order.join(',')).toBe(true);
    for (const id of ['total-value', 'all-tokens']) expect(html, id).not.toContain(`<details class="fold" id="${id}">`);
    const toc = html.slice(at('<nav class="otp"'), html.indexOf('</nav>', at('<nav class="otp"')));
    expect(toc).toContain('On this page');
    const links = [...toc.matchAll(/href="(#[^"]+)"/g)].map((m) => m[1]);
    expect(links.slice(0, 7)).toEqual(['#its-tokens', '#control', '#power-h', '#how-we-know', '#total-value', '#all-tokens', '#happened']);
    expect(html, 'Coinbase has its own page in the menu').not.toContain('also reads Coinbase');
    expect(html, 'the list is for wide screens only').not.toContain('<details class="otp-phone"');
  });

  for (const id of ['robinhood', 'ondo', 'xstocks']) {
    it(`/${id}: each answer with evidence links its fold in How we know, and only those`, async () => {
      const html = await (await get(`/${id}`)).text();
      const record = html.slice(html.indexOf('id="record"'), html.indexOf('id="power-h"'));
      const linked = [...record.matchAll(/<a class="ans-link" href="#(how-[a-z]+)">/g)].map((m) => m[1]!);
      const folds = [...html.matchAll(/<details class="how-full" id="(how-[a-z]+)">/g)].map((m) => m[1]!);
      expect(folds.length).toBeGreaterThan(0);
      expect(linked).toEqual(folds);
    });
  }

  it('/robinhood: the blocked addresses are linked once in view, under the address check, and in the Freeze evidence', async () => {
    await seedSnapshot(RECORD);
    const html = await (await get('/robinhood')).text();
    const record = html.slice(html.indexOf('id="record"'), html.indexOf('id="power-h"'));
    expect(record).not.toContain('/robinhood/blocked');
    expect(html.slice(html.indexOf('<section id="its-tokens"'), html.indexOf('<section id="control"'))).toContain('<a class="tok-link" href="/robinhood/blocked"><b>The 175 blocked addresses</b>');
    for (const [path, current] of [['/robinhood', '/robinhood'], ['/robinhood/tokens', '/robinhood/tokens'], ['/robinhood/blocked', '/robinhood/blocked'], ['/ondo', '/ondo']]) {
      const page = await (await get(path!)).text();
      expect(page.slice(page.indexOf('<aside class="sidebar">'), page.indexOf('</aside>')), path).toContain(`href="${current}" aria-current="page"`);
    }
    const freeze = html.slice(html.indexOf('id="how-freeze"'), html.indexOf('</details>', html.indexOf('id="how-freeze"')));
    expect(freeze).toContain('<a href="/robinhood/blocked">The 175 blocked addresses</a>');
  });

  it('/robinhood/tokens: every token in the table, under its own heading', async () => {
    const res = await get('/robinhood/tokens');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>Robinhood&#39;s tokens</h1>');
    expect(html).toContain('<table id="tokens">');
    expect(html).toContain('id="token-filter"');
    expect(html).toContain('<a href="/robinhood">');
  });

  it('/robinhood/blocked reads only the record of use from the snapshot, in one statement', async () => {
    await seedSnapshot(RECORD);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/robinhood/blocked', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<h1>The 175 blocked addresses</h1>');
    expect(counts.statements).toBe(1);
    expect((await readSiteControl(env.DB))?.blocked.still_blocked.length).toBe(RECORD.blocked.still_blocked.length);
  });

  it('a record not read in full, or older than the supply check allows, lists no blocked address: page and link card', async () => {
    const at = Date.parse(RECORD.read_at);
    const partial = renderBlockedPage({ ...RECORD, complete: false }, new Date(at + 60_000));
    expect(partial).toContain('Record of use not read yet.');
    expect(partial).not.toContain('<ul class="blocked-list">');
    const stale = renderBlockedPage(RECORD, new Date(at + 3 * 3_600_000));
    expect(stale).toContain('Record of use not read since 18 November 2026.');
    expect(stale).not.toContain('<ul class="blocked-list">');
    expect(renderBlockedPage(RECORD, new Date(at + 60_000))).toContain('<ul class="blocked-list">');
    await seedSnapshot({ ...RECORD, complete: false });
    const html = await (await get('/robinhood')).text();
    expect(html, 'no link card to a list the Freeze answer calls not read').not.toContain('<a class="tok-link" href="/robinhood/blocked">');
  });

  it('/robinhood/blocked answers before the record of use is read, and says so', async () => {
    const res = await get('/robinhood/blocked');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>Blocked addresses</h1>');
    expect(html).toContain('Record of use not read yet.');
  });

  it('the facts table no longer repeats who can mint or the multiplier once the five answers are there', async () => {
    const html = await (await get('/ondo')).text();
    const facts = html.slice(html.indexOf('<details class="fold" id="facts">'), html.indexOf('<details class="fold" id="questions">'));
    expect(facts).not.toContain('Who can mint');
    expect(facts).not.toContain('>Multiplier<');
    expect(facts).toContain('Chains');
  });

  it('/ondo: who holds the keys lists the timelocks read from the contracts', async () => {
    const html = await (await get('/ondo')).text();
    const power = html.slice(html.indexOf('<h3 id="power-h">Who holds the keys</h3>'));
    expect(power).toContain('<p class="hcard-t">Two timelocks with a 2-hour delay</p>');
  });

  it("who has power says 'Not read yet.' when no holder is stored", async () => {
    const { renderIssuerAnswers } = await import('../src/render/issuer-answers.js');
    const facts = { ...ISSUER_FACTS.find((f) => f.issuer === 'bstocks')!, answers: null };
    const html = renderIssuerAnswers({ id: 'bstocks', name: 'bStocks', where: '', page: '/bstocks', value: null, slices: null }, facts, [], '');
    const power = html.slice(html.indexOf('<h2 id="power-h">Who has power</h2>'));
    expect(power.slice(0, 200)).toContain('Not read yet.');
  });

  it('an answer shows its source: the contract read, its chain and block', async () => {
    const html = await (await get('/ondo')).text();
    const block = html.slice(html.indexOf('id="how-we-know"'), html.indexOf('</section>', html.indexOf('id="how-we-know"')));
    expect(block.toLowerCase()).toContain('href="https://eth.blockscout.com/address/0x2c158bc456e027b2affccadf1bdbd9f5fc4c5c8c"');
    expect(block).toMatch(/contract 0x2c15…5c8c on Ethereum at block [\d,]+<\/a>, read \d{4}-\d{2}-\d{2}/);
  });

  it('/robinhood costs 2 statements with both switches off', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/robinhood', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(counts.statements).toBe(2);
  });

  it('/ondo, /xstocks, /bstocks still read nothing', async () => {
    for (const id of ['ondo', 'xstocks', 'bstocks']) {
      const { proxy, counts } = budgetDb(env.DB);
      expect((await get(`/${id}`, { ...env, DB: proxy })).status).toBe(200);
      expect(counts.statements, id).toBe(0);
    }
  });
});

describe('validateIssuerFacts', () => {
  const ok = () => JSON.parse(JSON.stringify(ISSUER_FACTS.find((f) => f.issuer === 'ondo')));
  it('accepts the curated files: one per issuer, all five', () => {
    expect(ISSUER_FACTS.map((f) => f.issuer).sort()).toEqual(['bstocks', 'coinbase', 'ondo', 'robinhood', 'xstocks']);
  });
  it('every issuer answers the four design questions; bStocks from contracts found on chain', () => {
    for (const f of ISSUER_FACTS) expect(Object.keys(f.answers!).sort(), f.issuer).toEqual(['change', 'create', 'freeze', 'multiplier']);
    const b = ISSUER_FACTS.find((f) => f.issuer === 'bstocks')!;
    for (const q of ['create', 'change', 'freeze'] as const) {
      // freeze is read from the verified PauseManager and Compliance (fix pass, I6: never from function names).
      expect(b.answers![q].possible, q).toBe(true);
      expect(b.answers![q].holders.length, q).toBeGreaterThan(0);
      for (const h of b.answers![q].holders) expect(h.chain_id, q).toBe(56);
    }
    expect(b.found_on_chain).toMatchObject({ chain_id: 56, read_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(b.found_on_chain!.tokens).toBeGreaterThan(100);
  });

  it('answers validate: a source-less answer that claims a reading fails', () => {
    const f = ok();
    f.answers.create.sources = [];
    expect(() => validateIssuerFacts([f])).toThrow(/create.*source/);
    const g = ok();
    g.answers.change = { possible: null, holders: [], limit: null, text: 'not read yet', summary: 'not read yet', sources: [] };
    expect(() => validateIssuerFacts([g])).not.toThrow();
  });

  it('every answer carries a short summary for the home, at most 110 characters', () => {
    for (const f of ISSUER_FACTS) for (const a of Object.values(f.answers ?? {})) {
      expect(a.summary.length, `${f.issuer}: ${a.summary}`).toBeGreaterThan(0);
      expect(a.summary.length, `${f.issuer}: ${a.summary}`).toBeLessThanOrEqual(110);
    }
    const f = ok();
    f.answers.create.summary = 'x'.repeat(111);
    expect(() => validateIssuerFacts([f])).toThrow(/summary/);
  });

  it('a verdict word in an answer fails', () => {
    const f = ok();
    f.answers.create.text = 'A safe minter';
    expect(() => validateIssuerFacts([f])).toThrow(/verdict/);
  });

  it('a holder address that is not 40 hex fails; a holder kind outside the four fails', () => {
    const f = ok();
    f.answers.create.holders = [{ address: '0x1234', chain_id: 1, role: 'minter', kind: 'eoa', threshold: null, delay_s: null }];
    expect(() => validateIssuerFacts([f])).toThrow(/address/);
    const g = ok();
    g.answers.create.holders = [{ address: '0x' + 'a'.repeat(40), chain_id: 1, role: 'minter', kind: 'contract', threshold: null, delay_s: null }];
    expect(() => validateIssuerFacts([g])).toThrow(/kind/);
  });

  it("a role-holding proxy's upgrader is kept when its address and kind are valid, and fails otherwise", () => {
    const holder = { address: '0x' + 'a'.repeat(40), chain_id: 4663, role: 'MINTER_ROLE', kind: 'unknown', threshold: null, delay_s: null };
    const f = ok();
    f.answers.create.holders = [{ ...holder, upgrader: { address: '0x' + 'e'.repeat(40), kind: 'eoa', admin: '0x' + 'd'.repeat(40) } }];
    expect(validateIssuerFacts([f])[0]!.answers!.create.holders[0]!.upgrader).toEqual({ address: '0x' + 'e'.repeat(40), kind: 'eoa', admin: '0x' + 'd'.repeat(40) });
    const g = ok();
    g.answers.create.holders = [{ ...holder, upgrader: { address: '0x12', kind: 'eoa', admin: null } }];
    expect(() => validateIssuerFacts([g])).toThrow(/upgrader/);
    const h = ok();
    h.answers.create.holders = [{ ...holder, upgrader: { address: '0x' + 'e'.repeat(40), kind: 'contract', admin: null } }];
    expect(() => validateIssuerFacts([h])).toThrow(/upgrader/);
    const plain = ok();
    plain.answers.create.holders = [holder];
    expect('upgrader' in validateIssuerFacts([plain])[0]!.answers!.create.holders[0]!).toBe(false);
  });

  it("an answer's dated uses are kept when each has its text, day and block, and fail otherwise", () => {
    const use = { text: 'On Ethereum, code replaced: never since 3 September 2025.', read_on: '2026-11-19', block: 26_447_895 };
    const f = ok();
    f.answers.change.uses = [use];
    expect(validateIssuerFacts([f])[0]!.answers!.change.uses).toEqual([use]);
    const g = ok();
    g.answers.change.uses = [{ ...use, read_on: '19 Nov' }];
    expect(() => validateIssuerFacts([g])).toThrow(/uses/);
    const h = ok();
    h.answers.change.uses = [{ ...use, text: 'A safe record' }];
    expect(() => validateIssuerFacts([h])).toThrow(/verdict/);
    expect('uses' in validateIssuerFacts([ok()])[0]!.answers!.multiplier).toBe(false);
  });

  it('refuses a source that is not https, a verdict word, a bad day', () => {
    expect(() => validateIssuerFacts([{ ...ok(), minting: { text: 'x', source: 'http://a' } }])).toThrow(/https/);
    expect(() => validateIssuerFacts([{ ...ok(), control: 'a safe issuer' }])).toThrow(/verdict/);
    expect(() => validateIssuerFacts([{ ...ok(), read_on: '9 Nov' }])).toThrow(/read_on/);
    expect(() => validateIssuerFacts([ok(), ok()])).toThrow(/duplicate/);
  });
});

describe('the Coinbase page points to the kit that re-runs its checks', () => {
  it('links b20-verify under the checks; the other issuer pages do not', async () => {
    const { renderIssuerPage } = await import('../src/render/issuer-page.js');
    const { placeholderPills } = await import('../src/pills/coinbase.js');
    const facts = (id: 'coinbase' | 'ondo') => ISSUER_FACTS.find((f) => f.issuer === id)!;
    const parts = { head: '<h1>x</h1>', control: '', events: '' };
    const cb = renderIssuerPage('coinbase', facts('coinbase'), placeholderPills('coinbase', null), [], 8453, parts);
    expect(cb).toContain('Re-run these checks yourself: <a href="https://github.com/xplowdie/b20-verify">b20-verify</a>');
    expect(cb.indexOf('b20-verify')).toBeGreaterThan(cb.indexOf('id="checks"'));
    expect(cb.indexOf('b20-verify')).toBeLessThan(cb.indexOf('id="facts"'));
    expect(renderIssuerPage('ondo', facts('ondo'), placeholderPills('ondo', null), [], 1, parts)).not.toContain('b20-verify');
  });
});

describe('the issuer control block and the latest events (pages round, plan 2)', () => {
  beforeEach(async () => applySchema(env.DB));

  it("who controls Coinbase's tokens: five large tiles, a sentence per answer, the holder cards, How we know below them at full width", async () => {
    const { controlRows, readComparison } = await import('../src/comparison.js');
    const { renderIssuerControl } = await import('../src/render/issuer-answers.js');
    const row = controlRows(await readComparison(env, new Date())).find((r) => r.id === 'coinbase')!;
    const html = renderIssuerControl(row, ISSUER_FACTS.find((f) => f.issuer === 'coinbase')!);
    expect(html).toContain('<section id="control" aria-labelledby="control-h">');
    expect(html).toContain('<h2 id="control-h">Who controls Coinbase&#39;s tokens</h2>');
    expect((html.match(/class="ctg ct-/g) ?? []).length).toBe(5);
    expect((html.match(/<div class="ans-row">/g) ?? []).length).toBe(5);
    for (const s of row.slices!) expect(html, s.question).toContain(s.summary.replace(/'/g, '&#39;').replace(/&(?!#39;)/g, '&amp;'));
    // The evidence is no longer inside the five narrow answer columns: one block under them, a fold per answer.
    const answers = html.slice(html.indexOf('id="record"'), html.indexOf('id="power-h"'));
    expect(answers).not.toContain('<details');
    expect(html).toContain('<section id="how-we-know" aria-labelledby="how-h"><h3 id="how-h">How we know</h3>');
    expect((html.match(/<details class="how-full" id="how-[a-z]+"><summary>/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(html).toContain('<details class="how-full" id="how-create"><summary>Who mints</summary>');
    expect(html).toContain('<h3 id="power-h">Who holds the keys</h3>');
    expect(html).toContain('<p class="hcard-t">One key</p>');
    expect(html.indexOf('class="ct-large"')).toBeLessThan(html.indexOf('id="record"'));
    expect(html.indexOf('id="record"')).toBeLessThan(html.indexOf('id="power-h"'));
    expect(html.indexOf('id="power-h"')).toBeLessThan(html.indexOf('id="how-we-know"'));
  });

  it('an issuer without answers: five grey tiles, the no-list sentence once, holders not read yet', async () => {
    const { controlRows, readComparison } = await import('../src/comparison.js');
    const { renderIssuerControl } = await import('../src/render/issuer-answers.js');
    const { NO_LIST } = await import('../src/render/control-home.js');
    const row = { ...controlRows(await readComparison(env, new Date())).find((r) => r.id === 'bstocks')!, slices: null };
    const html = renderIssuerControl(row, { ...ISSUER_FACTS.find((f) => f.issuer === 'bstocks')!, answers: null });
    expect((html.match(/class="ctg ct-grey"/g) ?? []).length).toBe(5);
    expect((html.match(new RegExp(NO_LIST.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length).toBe(1);
    expect(html).toContain('Holders not read yet.');
  });

  it('the latest five events in plain words, and the link to all of the issuer\'s', async () => {
    const { renderIssuerEvents } = await import('../src/render/issuer-answers.js');
    const ev = (i: number) => ({ day: `2026-11-${String(20 - i).padStart(2, '0')}`, issuer: 'robinhood' as const, symbol: 'SOXX', text: `t${i}`, plain: `Robinhood did thing ${i}`, state: null, kind: 'use' as const, txs: [], href: '/t/SOXX', question: null });
    const html = renderIssuerEvents('robinhood', 'Robinhood', Array.from({ length: 8 }, (_, i) => ev(i)));
    expect(html).toContain('<section id="happened" aria-labelledby="happened-h">');
    expect(html).toContain('<h2 id="happened-h">What happened</h2>');
    expect((html.match(/<li>/g) ?? []).length).toBe(5);
    expect(html).toContain('Robinhood did thing 0');
    expect(html).not.toContain('Robinhood did thing 5');
    expect(html).toContain('<p><a href="/events/robinhood">All of Robinhood&#39;s events</a></p>');
    expect(renderIssuerEvents('ondo', 'Ondo Global Markets', [])).toContain('<p class="muted">Nothing seen yet.</p>');
  });
});

describe('Ondo, xStocks and bStocks with the home blocks (pages round, plan 2)', () => {
  beforeEach(async () => applySchema(env.DB));

  for (const id of ['ondo', 'xstocks', 'bstocks'] as const) {
    it(`/${id}: its tokens, control, the checks, facts and open questions folded, then events; On this page links them; nothing lost`, async () => {
      const res = await get(`/${id}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      const at = (m: string) => html.indexOf(m);
      const order = ['<section id="its-tokens"', '<section id="control"', '<details class="fold" id="checks">', '<details class="fold" id="facts">', '<details class="fold" id="questions">', '<section id="happened"'].map(at);
      const rail = html.slice(at('<nav class="otp"'), html.indexOf('</nav>', at('<nav class="otp"')));
      for (const a of ['#its-tokens', '#control', '#checks', '#facts', '#questions', '#happened']) expect(rail, a).toContain(`href="${a}"`);
      expect(html).not.toContain('<details class="otp-phone"');
      expect(order.every((x) => x > 0), order.join(',')).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(html).not.toMatch(/<details class="fold"[^>]* open/);
      expect(html).not.toContain('class="ctl-power"');
      expect(html).toContain(`<a href="/events/${id}">`);
      expect(html.match(/<h1\b/g)).toHaveLength(1);
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size).toBe(ids.length);
    });
  }

  it('without an events read the section links to the issuer\'s events and claims nothing', async () => {
    const { renderIssuerEvents } = await import('../src/render/issuer-answers.js');
    const html = renderIssuerEvents('ondo', 'Ondo Global Markets', null);
    expect(html).not.toContain('Nothing seen yet');
    expect(html).toContain('<a href="/events/ondo">All of Ondo Global Markets&#39; events</a>');
  });
});

describe('/robinhood with the home blocks (pages round, plan 2)', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    await seedSnapshot();
  });

  it('its tokens (the address check), control, the largest tokens, then events; the anchors others link to, once each', async () => {
    const html = await (await get('/robinhood')).text();
    const at = (m: string) => html.indexOf(m);
    const order = ['<section id="its-tokens"', 'id="check"', '<section id="control"', 'id="all-tokens"', '<section id="happened"'].map(at);
    expect(order.every((x) => x > 0), order.join(',')).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const id of ['record', 'all-tokens', 'check']) expect((html.match(new RegExp(` id="${id}"`, 'g')) ?? []).length, id).toBe(1);
    expect(html).not.toMatch(/<details class="fold"[^>]* open/);
    expect(html).not.toContain('class="ctl-issuer"');
    expect(html).toContain('<a href="/events/robinhood">All of Robinhood&#39;s events</a>');
    expect(html).toContain('203 of 203 tokens match every mint and burn, checked every 10 minutes');
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

});
