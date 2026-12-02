import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import app from '../src/index.js';
import type { SiteSnapshot, SiteSnapshotToken, TokenSummaryRow } from '../src/reads.js';
import { NO_HOME_EXTRAS, readTokenPageSummary } from '../src/reads.js';
import { renderTokenPage, verdictLine } from '../src/render/token-page.js';
import { renderIndexPage, renderTokensPage } from '../src/render/index-page.js';
import { RECORD } from './helpers/control-record.js';
import { IMPOSTORS, OTHER_ISSUER_LOOK_ALIKES, OTHER_ISSUER_TOKENS, REGISTRY } from '../src/registry.gen.js';
import { escapeHtml } from '../src/render/layout.js';
import { DOCUMENTED_DECIMALS } from '../src/docs.js';
import { PAGE_CSS, PAGE_CSS_HREF } from '../src/render/styles.js';
import { TOKEN_PRICE, EVENTS_PRICE, INCIDENTS_PRICE, SNAPSHOT_PRICE } from '../src/x402-prices.js';
import wranglerConfig from '../wrangler.jsonc?raw';

// Route tests seed timestamps relative to Date.now(), because the pages compare against the wall
// clock; the market-state tests call renderIndexPage with a fixed `now` instead.

function freshIso(referenceMs: number, minutesAgo = 5): string {
  return new Date(referenceMs - minutesAgo * 60_000).toISOString();
}

function tokenEntry(
  overrides: Partial<SiteSnapshotToken> & Pick<SiteSnapshotToken, 'token_id' | 'ticker' | 'address'>,
  referenceMs: number
): SiteSnapshotToken {
  return {
    state_as_of_block: 64_000_000,
    state_as_of_time: freshIso(referenceMs),
    total_supply: '1000000000000000000000', // 1,000 shares at 18 decimals
    treasury_balance: '500000000000000000000',
    ui_multiplier: '1000000000000000000', // 1.0 at 1e18 fixed-point
    ledger_as_of_block: 64_000_000,
    ledger_coverage_24h: 'complete',
    ledger_coverage_7d: 'complete',
    events_24h: 3,
    events_7d: 20,
    flags: [],
    ...overrides,
  };
}

async function seedSnapshot(
  db: D1Database,
  tokens: SiteSnapshotToken[],
  opts: { referenceMs: number; asOfBlock?: number; asOfTime?: string; lastEventBlock?: number; extra?: Record<string, unknown> }
) {
  const asOfBlock = opts.asOfBlock ?? 64_000_000;
  const asOfTime = opts.asOfTime ?? freshIso(opts.referenceMs);
  const lastEventBlock = opts.lastEventBlock ?? asOfBlock;
  const json = JSON.stringify({ as_of_time: asOfTime, as_of_block: asOfBlock, last_event_block: lastEventBlock, tokens, ...opts.extra });
  await db
    .prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)')
    .bind(json, asOfTime, asOfBlock)
    .run();
}

// Real registry entries: names and decimals come from the registry, so fixtures use real pairs.
const ADBE = { address: '0x232b8ed6377be97813853b0ac104c4cda8378d1b', ticker: 'ADBE' };
const JNJ = { address: '0x03dfbbe0ac4e7bcdafd08ed41a400326b77d8c80', ticker: 'JNJ' };
const VTI = { address: '0x0594134df3f171a354d9c85ebd65b7a6148f6d09', ticker: 'VTI' };
// The real NVDA entry: the one REGISTRY ticker with known IMPOSTORS (`mimics` points at this address).
const NVDA = { address: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec', ticker: 'NVDA' };

describe('GET / — dashboard index', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('the homepage renders from two statements: the site snapshot, then the series row and latest report week', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry({ token_id: 1, ...ADBE, events_7d: 50 }, now), // healthy
        tokenEntry({ token_id: 2, ...JNJ, ledger_coverage_24h: 'gap', events_7d: 10 }, now), // interrupted
        tokenEntry(
          {
            token_id: 3,
            ...VTI,
            state_as_of_block: null,
            state_as_of_time: null,
            total_supply: null,
            treasury_balance: null,
            ui_multiplier: null,
            events_7d: 5,
          },
          now
        ), // never snapshotted
      ],
      { referenceMs: now }
    );
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/robinhood'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(counts.statements).toBe(2);
    // The comparison read (≤ 20 rows in a quiet database, as on / ) and the extras (≤ 4).
    expect(counts.rowsRead).toBeLessThanOrEqual(24);
    expect(html).toContain('ADBE');
    expect(html).toMatch(/ledger behind|ledger gap/); // the state appears as TEXT
    expect(html).not.toMatch(/suspect|suspicious|official|fraud/i); // forbidden vocabulary
    // Figures in tabular digits: the rule is in the linked style sheet.
    expect(html).toContain(`<link rel="stylesheet" href="${PAGE_CSS_HREF}">`);
    expect(PAGE_CSS).toContain('tabular-nums');
    // The address check: a plain GET form to /search, no JavaScript needed.
    expect(html).toContain('<section class="card" id="check"><div class="card-head"><h2>Check a contract address</h2></div>');
    expect(html).toContain('<form class="check" action="/search" method="get"><label class="sr" for="check-q">Contract address</label><input id="check-q" name="q"');
    expect(html).toContain('<a href="/docs#address-lookup">GET /v1/address/{address}</a>');
  });

  it('a token that was never snapshotted says so instead of showing an empty or zeroed cell', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry(
          {
            token_id: 1,
            ...VTI,
            state_as_of_block: null,
            state_as_of_time: null,
            total_supply: null,
            treasury_balance: null,
            ui_multiplier: null,
            events_24h: 0, // a REAL zero count is fine to show as 0 — distinct from a fabricated one
            events_7d: 0,
          },
          now
        ),
      ],
      { referenceMs: now }
    );
    const res = await app.fetch(new Request('https://x/robinhood'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('never snapshotted');
    const occurrences = html.split('not measured yet').length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2); // the shares cell and the status label
    expect(html).not.toMatch(/<td class="num">\s*<\/td>/); // never a blank numeric cell
  });

  it('the stale banner keys off state_age (as_of_time vs the wall clock), not the coverage axis', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry(
          {
            token_id: 1,
            ...ADBE,
            ledger_coverage_24h: 'complete', // coverage says everything is fine...
            ledger_coverage_7d: 'complete',
          },
          now
        ),
      ],
      { referenceMs: now, asOfTime: new Date(now - 3 * 60 * 60_000).toISOString() } // ...but the snapshot itself is 3h old
    );
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/robinhood'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('class="banner"'); // the banner APPEARS despite coverage='complete'
    expect(html).toContain('<div class="tile warn" data-tile="incidents">');
    expect(html).toContain('data is 3h old');
    expect(counts.statements).toBe(2);
  });

  it('no stale banner when the snapshot is recent, even with a partial/gap coverage window', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry(
          { token_id: 1, ...JNJ, ledger_coverage_24h: 'gap' }, // a real interruption, but a recent one
          now
        ),
      ],
      { referenceMs: now } // as_of_time defaults to "5 minutes ago" — fresh
    );
    const res = await app.fetch(new Request('https://x/robinhood'), env);
    const html = await res.text();
    expect(html).not.toContain('class="banner"');
  });

  it('a row whose own balance snapshot is stale (>2h) reads "collection stopped" even while the page itself is fresh', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [tokenEntry({ token_id: 1, ...ADBE, state_as_of_time: new Date(now - 3 * 60 * 60_000).toISOString() }, now)],
      { referenceMs: now } // page-level as_of_time stays fresh (default)
    );
    const res = await app.fetch(new Request('https://x/robinhood'), env);
    const html = await res.text();
    expect(html).toContain('collection stopped');
    expect(html).not.toContain('class="banner"'); // the PAGE hasn't gone stale, only this one row
  });

  it('sorts by ≈ USD with priced tokens first, then the unpriced ones by shares', async () => {
    const now = Date.now();
    const fig = (usd: number | null) => ({ ticker: 'X', supply: 1, price_usd: usd === null ? null : 1, price_updated_at: null, price_paused: false, usd, change_7d_pct: null, change_30d_pct: null });
    await seedSnapshot(
      env.DB,
      [
        tokenEntry({ token_id: 1, ...ADBE, figures: fig(10) }, now),
        tokenEntry({ token_id: 2, ...JNJ, figures: fig(1000) }, now),
        tokenEntry({ token_id: 3, ...VTI, figures: fig(null), total_supply: '9000000000000000000000000' }, now),
      ],
      { referenceMs: now }
    );
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    const idx = (t: string) => html.indexOf(`<a href="/t/${t}">${t}</a></td>`);
    expect(idx('JNJ')).toBeLessThan(idx('ADBE'));
    expect(idx('ADBE')).toBeLessThan(idx('VTI'));
  });

  it('formats bigint share counts without ever going through Number()', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry(
          {
            token_id: 1,
            ...ADBE,
            total_supply: '123456789000000000000000000', // far beyond Number's safe integer range
            ui_multiplier: '2000000000000000000', // 2.0x
          },
          now
        ),
      ],
      { referenceMs: now }
    );
    const res = await app.fetch(new Request('https://x/robinhood'), env);
    const html = await res.text();
    // 123,456,789 shares * 2.0 = 246,913,578 — formatted with thousands separators, no precision loss.
    expect(html).toContain('246,913,578');
  });

  it('PUBLIC_ENABLED=0 serves 503 on the index too (kill-switch applies to every route)', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE }, now)], { referenceMs: now });
    const res = await app.fetch(new Request('https://x/robinhood'), { ...env, PUBLIC_ENABLED: '0' });
    expect(res.status).toBe(503);
  });

  it('never crashes when the index is not processed yet', async () => {
    const res = await app.fetch(new Request('https://x/robinhood'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<p class="muted">The index is not processed yet.</p>');
    expect(html).not.toContain('materialized');
  });
});

describe('renderIndexPage — market state is an independent axis', () => {
  // Market state follows the calendar, so these pin `now`: 2026-09-16 is a Wednesday, 2026-09-19 a Saturday.
  const SATURDAY_NOON_UTC = new Date('2026-09-19T12:00:00.000Z'); // market closed (weekend)
  const WEEKDAY_NOON_UTC = new Date('2026-09-16T12:00:00.000Z'); // market open

  function snapshotWith(tokens: SiteSnapshotToken[], now: Date, asOfBlock = 64_000_000): SiteSnapshot {
    return { as_of_time: now.toISOString(), as_of_block: asOfBlock, last_event_block: asOfBlock, tokens };
  }

  it('shows the market-closed indicator on a weekend', () => {
    const html = renderIndexPage(
      snapshotWith([tokenEntry({ token_id: 1, ...ADBE }, SATURDAY_NOON_UTC.getTime())], SATURDAY_NOON_UTC),
      SATURDAY_NOON_UTC
    );
    expect(html).toContain('market closed');
  });

  it('does not show the market-closed indicator on a weekday', () => {
    const html = renderIndexPage(
      snapshotWith([tokenEntry({ token_id: 1, ...ADBE }, WEEKDAY_NOON_UTC.getTime())], WEEKDAY_NOON_UTC),
      WEEKDAY_NOON_UTC
    );
    expect(html).not.toContain('market closed');
  });

  it('a declared gap still renders as "ledger gap" while the market is closed — market state never masks a real interruption', () => {
    const html = renderIndexPage(
      snapshotWith(
        [tokenEntry({ token_id: 1, ...JNJ, ledger_coverage_24h: 'gap' }, SATURDAY_NOON_UTC.getTime())],
        SATURDAY_NOON_UTC
      ),
      SATURDAY_NOON_UTC
    );
    expect(html).toContain('<td class="col-note"><span class="note-warn">ledger gap</span></td>'); // the row's OWN state, unmasked
    expect(html).toContain('market closed'); // the independent market note, shown ALONGSIDE it
  });
});

// The token page reads public_token_summary and events, so these tests seed those tables.

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TREASURY_ADDR = '0x1111111111111111111111111111111111111111';
const HOLDER_ADDR = '0x2222222222222222222222222222222222222222';
const REDEMPTION_ADDR = '0x3333333333333333333333333333333333333333';

async function seedTokenRow(db: D1Database, id: number, token: { address: string; ticker: string }, decimals = 18) {
  await db
    .prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, 'treasury', '[]')"
    )
    .bind(id, token.address, token.ticker, decimals)
    .run();
}

async function seedTokenSummary(
  db: D1Database,
  tokenId: number,
  token: { address: string; ticker: string },
  referenceMs: number,
  overrides: Partial<TokenSummaryRow> = {}
) {
  const row: TokenSummaryRow = {
    token_id: tokenId,
    ticker: token.ticker,
    address: token.address,
    state_as_of_block: 64_000_000,
    state_as_of_time: freshIso(referenceMs),
    total_supply: '123456789000000000000000000', // 123,456,789 shares at 18 decimals
    treasury_balance: '500000000000000000000',
    ui_multiplier: '2000000000000000000', // 2.0x
    ledger_as_of_block: 64_000_000,
    ledger_coverage_24h: 'complete',
    ledger_coverage_7d: 'complete',
    events_24h: 4,
    events_7d: 4,
    flags: '[]',
    updated_at: freshIso(referenceMs),
    ...overrides,
  };
  await db
    .prepare(
      `INSERT INTO public_token_summary
        (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
         ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d,
         flags, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.token_id,
      row.ticker,
      row.address,
      row.state_as_of_block,
      row.state_as_of_time,
      row.total_supply,
      row.treasury_balance,
      row.ui_multiplier,
      row.ledger_as_of_block,
      row.ledger_coverage_24h,
      row.ledger_coverage_7d,
      row.events_24h,
      row.events_7d,
      row.flags,
      row.updated_at
    )
    .run();
}

async function seedEvent(
  db: D1Database,
  tokenId: number,
  e: { block: number; tx_hash: string; log_index: number; from_addr: string; to_addr: string; value: string; kind: string }
) {
  await db
    .prepare(
      `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
       VALUES (?, ?, '0xblockhash', ?, ?, ?, ?, ?, ?)`
    )
    .bind(tokenId, e.block, e.tx_hash, e.log_index, e.from_addr, e.to_addr, e.value, e.kind)
    .run();
}

async function setSummaryColumns(db: D1Database, tokenId: number, cols: Record<string, string | number | null>) {
  const names = Object.keys(cols);
  await db
    .prepare(`UPDATE public_token_summary SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE token_id = ?`)
    .bind(...names.map((n) => cols[n]), tokenId)
    .run();
}

async function seedHistoryProof(db: D1Database, tokenId: number, p: { status: string; diff: string | null; checkedAt: string; snapBlock?: number }) {
  await db
    .prepare("INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (?, ?, NULL, '0', ?, ?, ?)")
    .bind(tokenId, p.snapBlock ?? 64_000_000, p.diff, p.status, p.checkedAt)
    .run();
}

/** The Cache API middleware stores every 200 under the path with the query string dropped, so a
 * test that changes the data and fetches the same page again must drop that entry first. */
async function fetchFresh(url: string, e: typeof env = env): Promise<Response> {
  const u = new URL(url);
  await caches.default.delete(`${u.origin}${u.pathname}`);
  return app.fetch(new Request(url), e);
}

async function seedTokenSeries(db: D1Database, tokenId: number, series: unknown) {
  await db.prepare("INSERT INTO public_token_series (token_id, json, built_day) VALUES (?, ?, '2026-10-06')").bind(tokenId, JSON.stringify(series)).run();
}

const THREE_DAYS = {
  token_id: 1,
  built_day: '2026-10-06',
  multiplier_from: '2026-10-04',
  points: [
    ['2026-10-04', 63_000_000, '100000000000000000000000000', 200_000_000, null],
    ['2026-10-05', 63_500_000, '110000000000000000000000000', 220_000_000, 26_400_000_000],
    ['2026-10-06', 63_900_000, '123456789000000000000000000', 246_913_578, null],
  ],
  gaps: [],
};

describe('GET /t/:param — token page', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('token page: 3 statements, <=60 rows, shows the verification box and the multiplier formula', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    // Ordered oldest -> newest here; the route's own ORDER BY block DESC re-sorts on read.
    await seedEvent(env.DB, 1, { block: 64_000_001, tx_hash: '0xtx1', log_index: 0, from_addr: HOLDER_ADDR, to_addr: ZERO_ADDR, value: '500000000000000000', kind: 'burn' });
    await seedEvent(env.DB, 1, { block: 64_000_002, tx_hash: '0xtx2', log_index: 0, from_addr: TREASURY_ADDR, to_addr: HOLDER_ADDR, value: '1000000000000000000', kind: 'issue' });
    await seedEvent(env.DB, 1, { block: 64_000_003, tx_hash: '0xtx3', log_index: 0, from_addr: ZERO_ADDR, to_addr: TREASURY_ADDR, value: '1000000000000000000', kind: 'mint' });
    await seedEvent(env.DB, 1, { block: 64_000_004, tx_hash: '0xtx4', log_index: 0, from_addr: HOLDER_ADDR, to_addr: REDEMPTION_ADDR, value: '250000000000000000', kind: 'redeem' });

    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/t/ADBE'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(counts.statements).toBe(4); // readTokenPageSummary + readComparison (the stock block) + readRecentEvents + readTokenSeries
    expect(html.indexOf('<section class="stock-top">')).toBeGreaterThan(-1);
    expect(html.indexOf('<section class="stock-top">')).toBeLessThan(html.indexOf('<div class="token-grid">'));
    expect(counts.rowsRead).toBeLessThanOrEqual(60);

    expect(html).toContain('shares outstanding = totalSupply × uiMultiplier / 1e18');
    // The fixed vocabulary: all four explained kinds, and the fallback word for anything else.
    expect(html).toContain('minted');
    expect(html).toContain('issued');
    expect(html).toContain('burned');
    expect(html).toContain('redeemed');
    expect(html).not.toMatch(/suspect|suspicious|official|fraud/i); // forbidden vocabulary

    // Independent verification: a link per transaction...
    expect(html).toContain('https://robinhoodchain.blockscout.com/tx/0xtx1');
    expect(html).toContain('https://robinhoodchain.blockscout.com/tx/0xtx2');
    expect(html).toContain('https://robinhoodchain.blockscout.com/tx/0xtx3');
    expect(html).toContain('https://robinhoodchain.blockscout.com/tx/0xtx4');
    // ...and per address.
    expect(html).toContain(`https://robinhoodchain.blockscout.com/address/${TREASURY_ADDR}`);

    // The "Verify it yourself" box: the exact eth_calls, runnable without trusting this page.
    expect(html).toContain('eth_call');
    expect(html).toContain('0xa60bf13d'); // uiMultiplier() selector
    expect(html).toContain('0x18160ddd'); // totalSupply() selector
    // No balanceOf call: "What you should see" has no expected value for it, so it is not offered.
    expect(html).not.toContain('0x70a08231');
    expect(html).not.toContain('balanceOf');
  });

  it('a token with no labels has no Labels card', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, JNJ);
    await seedTokenSummary(env.DB, 1, JNJ, now);
    const res = await app.fetch(new Request('https://x/t/JNJ'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('id="labels"');
    expect(html).not.toContain('<h2>Labels</h2>');
    expect(html).not.toContain('human review');
  });

  it('an address that is a known impostor renders its class for free, without resolving by ticker', async () => {
    const impostor = IMPOSTORS[0]; // classification: 'impostor', ticker collides with the real NVDA
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request(`https://x/t/${impostor.address}`), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    // `impostor` is the registry's value; the pages call it a look-alike.
    expect(impostor.classification).toBe('impostor');
    expect(html).toContain('Classification: look-alike.');
    expect(html).toContain('<title>pegproof — NVDA (look-alike)</title>');
    expect(html).not.toMatch(/impostor/i);
    // The registry's evidence is an internal note; the page compares in its own words instead.
    expect(html).not.toContain(escapeHtml(impostor.evidence));
    expect(html).toContain('This address is not in the pegproof registry.');
    expect(html).toContain('On-chain name: NVDA.');
    expect(html).toContain(`The tracked token with the ticker NVDA is <a href="/t/${impostor.mimics}">NVIDIA</a>`);
    expect(html).not.toMatch(/suspect|suspicious|official|fraud/i);
    // One page per catalogue entry would spend the whole per-IP limit (100/min) and 429 the tests
    // after this one; the limiter has tests of its own.
    const unlimited = { ...env, PUBLIC_LIMITER: undefined };
    for (const other of IMPOSTORS) {
      const page = await (await app.fetch(new Request(`https://x/t/${other.address}`), unlimited)).text();
      expect(page).not.toContain(escapeHtml(other.evidence));
      // The on-chain name is the contract's own choice (one calls itself "Coinbase | Official Team"); only pegproof's words are checked.
      expect(page.split(escapeHtml(other.name)).join(''), other.address).not.toMatch(/suspect|suspicious|official|fraud/i);
    }
    // An impostor address resolves from the registry alone: no D1.
    expect(counts.statements).toBe(0);
  });

  it('another issuer\'s token renders what that issuer lists and Robinhood\'s token for the stock, without D1', async () => {
    const nvdaOn = OTHER_ISSUER_TOKENS.find((t) => t.ticker === 'NVDAon')!;
    const nvda = REGISTRY.find((e) => e.ticker === 'NVDA')!;
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request(`https://x/t/${nvdaOn.address}`), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>pegproof — NVDAon (Ondo Global Markets)</title>');
    expect(html).toContain('Not in the pegproof registry: this is not a Robinhood Stock Token. Ondo Global Markets lists this address as its NVDAon');
    expect(html).toContain('<a href="https://docs.ondo.finance/addresses">docs.ondo.finance/addresses</a>, as of 2026-10-28');
    expect(html).toContain('pegproof does not check this token&#39;s supply.');
    expect(html).toContain(`Robinhood&#39;s Stock Token for NVDA is <a href="/t/${nvda.address}">NVIDIA</a>`);
    expect(html).not.toMatch(/suspect|suspicious|official|fraud/i);
    // A stock Robinhood does not tokenise (HOOD) has no Robinhood line.
    const hoodOn = OTHER_ISSUER_TOKENS.find((t) => t.ticker === 'HOODon')!;
    const hoodHtml = await (await app.fetch(new Request(`https://x/t/${hoodOn.address}`), { ...env, DB: proxy })).text();
    expect(hoodHtml).not.toContain('Robinhood&#39;s Stock Token for');
    expect(counts.statements).toBe(0);
  });

  it('a copy of another issuer\'s token renders as a look-alike pointing at the listed address, without D1', async () => {
    const copy = OTHER_ISSUER_LOOK_ALIKES[0];
    const copied = OTHER_ISSUER_TOKENS.find((t) => t.address === copy.imitates)!;
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request(`https://x/t/${copy.address}`), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>pegproof — BMNRon (look-alike)</title>');
    expect(html).toContain('Classification: look-alike. This address is not in the pegproof registry, and it is not in the published contract list of Ondo Global Markets.');
    expect(html).toContain(`The address Ondo Global Markets lists as BMNRon is <a href="/t/${copied.address}">`);
    expect(html.split(escapeHtml(copy.name)).join('')).not.toMatch(/suspect|suspicious|official|fraud|impostor/i);
    expect(counts.statements).toBe(0);
  });

  it('a real token with known impostors renders the look-alikes card, in its own words', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    // Non-empty first, so the test cannot pass on zero impostors.
    const impostors = IMPOSTORS.filter((i) => i.mimics?.toLowerCase() === NVDA.address.toLowerCase());
    expect(impostors.length).toBeGreaterThan(0);

    const res = await app.fetch(new Request('https://x/t/NVDA'), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<strong>Other contracts on Robinhood Chain call themselves NVDA.</strong>');
    for (const impostor of impostors) {
      expect(html).toContain(impostor.address);
      // the registry's evidence text says "official"; the card compares in this page's own words
      expect(html).not.toContain(escapeHtml(impostor.evidence));
    }
    expect(html).not.toMatch(/official/i);
    // The 'unknown'-classified NVDA entries have `mimics: null` and are not look-alikes of NVDA.
    const unresolved = IMPOSTORS.filter((i) => i.ticker === 'NVDA' && i.mimics === null);
    expect(unresolved.length).toBeGreaterThan(0); // sanity: the fixture still has some to exclude
    for (const u of unresolved) expect(html).not.toContain(u.address);
  });
});

// The ETag/CORS middleware covers every free GET; /health on an empty schema is enough to drive it.
describe('CORS, ETag, and Cache-Control on free GET routes', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('ETag is stable across identical requests and honours If-None-Match with a 304', async () => {
    const r1 = await app.fetch(new Request('https://x/health'), env);
    const etag = r1.headers.get('ETag');
    expect(etag).toBeTruthy();
    const r2 = await app.fetch(new Request('https://x/health'), env);
    expect(r2.headers.get('ETag')).toBe(etag);
    const r3 = await app.fetch(new Request('https://x/health', { headers: { 'If-None-Match': etag! } }), env);
    expect(r3.status).toBe(304);
    expect(await r3.text()).toBe('');
  });

  it('free GET routes carry permissive CORS', async () => {
    const res = await app.fetch(new Request('https://x/health'), env);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('a body that actually changes gets a different ETag — the validator tracks content, not just presence', async () => {
    const before = await app.fetch(new Request('https://x/health'), env);
    const etagBefore = before.headers.get('ETag');
    const recentTs = new Date(Date.now() - 5 * 60_000).toISOString();
    await env.DB.prepare("INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000000, '0xaa', ?)").bind(recentTs).run();
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')").run();
    await env.DB.prepare('INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, ?, 64000000, \'0xaa\', \'100\', 1)').bind(recentTs).run();
    // Evict the cached /health so the second read is fresh: the ETag must follow the content.
    await caches.default.delete('https://x/health');
    const after = await app.fetch(new Request('https://x/health'), env);
    expect(after.headers.get('ETag')).not.toBe(etagBefore);
  });

  it('the kill-switch 503 carries no ETag — a body that was never meant to be cached gets no validator', async () => {
    const res = await app.fetch(new Request('https://x/health'), { ...env, PUBLIC_ENABLED: '0' });
    expect(res.status).toBe(503);
    expect(res.headers.get('ETag')).toBeNull();
  });
});

describe('GET /docs', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('/docs states the unit formula and the kind enum', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('shares outstanding = total_supply × ui_multiplier / 1e18');
    for (const k of ['mint', 'burn', 'issue', 'redeem', 'transfer']) expect(html).toContain(k);
    expect(html).toContain('/api/v1');
  });

  it('/docs states the envelope\'s two distinct as-of fields and what ledger_coverage does not promise', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('state_as_of_block');
    expect(html).toContain('ledger_as_of_block');
    expect(html).toMatch(/is NOT a freshness guarantee/i);
  });

  // Everything is free since 2026-11-27 (payments.ts): /docs lists the data routes and quotes no price.
  it('/docs lists the four data routes as free, with no price and no payment header', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    for (const r of ['/api/v1/token/', '/api/v1/token/{...}/events', '/api/v1/incidents', '/api/v1/snapshot/']) expect(html, r).toContain(r);
    for (const price of [TOKEN_PRICE, EVENTS_PRICE, INCIDENTS_PRICE, SNAPSHOT_PRICE]) expect(html).not.toContain(price);
    expect(html).not.toMatch(/x402|USDC|PAYMENT-|billed|per call/i);
    expect(html).toContain('Free, with no account and no API key, like every route here');
  });

  it('/docs states the data routes\' CORS and methods exactly as served', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('Every response, errors included, carries <code>Access-Control-Allow-Origin: *</code>.');
    expect(html).toContain('any other method gets a <code>405</code> with <code>Allow: GET, OPTIONS</code>');
  });

  it('/docs states the rate limit as wrangler.jsonc configures it, for every route', async () => {
    const m = /"name": "PUBLIC_LIMITER"[^}]*"limit": (\d+), "period": (\d+)/.exec(wranglerConfig);
    expect(m).not.toBeNull();
    expect(m![2]).toBe('60');
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain(`Like every route, they count toward the limit of ${m![1]} requests a minute per client IP; over it a request gets a <code>429</code> with <code>Retry-After</code>.`);
  });

  it('/docs says which 200s carry no financial data: candidates, a look-alike, a token not processed yet', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toMatch(/candidates/i);
    expect(html).toMatch(/look-alike/i);
    expect(html).toMatch(/is not processed yet/i);
    expect(html).not.toMatch(/never been snapshotted|have not been built/);
  });

  it('/docs prose is in sentence case: capitals only for literal output, protocols and acronyms', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    const prose = main.replace(/<code>[\s\S]*?<\/code>/g, ' ').replace(/<[^>]+>/g, ' ');
    const ALLOWED = new Set(['API', 'JSON', 'HTML', 'CSV', 'GET', 'CORS', 'HTTP', 'USDC', 'UTC', 'POSIX', 'RPC', 'MATCH', 'DIFFERS', 'NOT', 'CHECKED', 'ERC20', 'URL', 'CC-BY-4.0', 'CC', 'BY', 'ID', 'USD', 'MCP']);
    const shouted = [...prose.matchAll(/\b[A-Z][A-Z0-9]{2,}\b/g)].map((m) => m[0]).filter((w) => !ALLOWED.has(w));
    expect(shouted).toEqual([]);
    // NOT appears only in the literal NOT CHECKED that verify.sh prints
    expect(prose.match(/\bNOT\b/g)!.length).toBe(prose.match(/\bNOT CHECKED\b/g)!.length);
    for (const section of main.split(/<h2[ >]/).slice(1)) expect((section.match(/<strong>/g) ?? []).length, section.slice(0, 60)).toBeLessThanOrEqual(1);
  });

  it('/docs lists every JSON data route and says what verify.sh compares and what it only prints', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('<li>JSON data routes (<code>/health</code>, <code>/v1/series*</code>, <code>/v1/address/{address}</code> and the <code>/api/v1/*</code> routes)');
    expect(html).not.toContain('once activated');
    expect(html).toContain('and prints MATCH or DIFFERS for each, or NOT CHECKED when the node gives no answer. Then it prints the shares and the value estimate they give.');
    expect(html).toContain('"methodology_url": "...", // the methodology, /methodology');
  });

  it('/docs is served with the free-route CORS and ETag headers, same as every other free GET route', async () => {
    const res = await app.fetch(new Request('https://x/docs'), env);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('ETag')).toBeTruthy();
  });

  // /docs states decimals=18 for every token; checked against the real registry.
  it('DOCUMENTED_DECIMALS (stated as "decimals=18" on /docs) matches every REGISTRY entry\'s decimals, not just today\'s assumption', async () => {
    expect(REGISTRY.length).toBeGreaterThan(0); // sanity: the fixture would trivially pass on an empty registry
    expect(REGISTRY.every((e) => e.decimals === DOCUMENTED_DECIMALS)).toBe(true);

    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain(`decimals=${DOCUMENTED_DECIMALS}`);
  });

  // The free-routes table's Cache-Control column, checked against the real response headers.
  it("/docs' Cache-Control table matches the real response headers for /, /health, and /docs itself", async () => {
    const docsHtml = await (await app.fetch(new Request('https://x/docs'), env)).text();
    // The trailing </code> keeps "GET /" from also matching "GET /health".
    const rowSeconds = (routeMarkerRegex: string): string => {
      const match = docsHtml.match(new RegExp(`<code>GET ${routeMarkerRegex}</code></td><td>(\\d+)s`));
      expect(match, `docs table row for "GET ${routeMarkerRegex}" not found`).toBeTruthy();
      return match![1];
    };
    const cases: Array<[path: string, routeMarkerRegex: string]> = [
      ['/', '\\/'],
      ['/tokens.csv', '\\/tokens\\.csv'],
      ['/reports', '\\/reports'],
      ['/reports/2026-w41.csv', '\\/reports\\/\\{week\\}\\.csv'],
      ['/health', '\\/health'],
      ['/status', '\\/status'],
      ['/docs', '\\/docs'],
    ];
    await env.DB.prepare("INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES ('2026-w41', ?, 1, 1, '2026-10-10T01:10:00.000Z', NULL)")
      .bind(JSON.stringify({ week: '2026-w41', close_time: '2026-10-10T00:00:00.000Z', read_at_block: 1, read_at_time: '2026-10-10T01:05:00.000Z', frozen_at: '2026-10-10T01:10:00.000Z', ledger_complete: true, sentence: 's', aggregates: { total_usd: 0, priced_tokens: 0, measured_7d: 0, grew_7d: 0, shrank_7d: 0, flat_7d: 0, top_growing: [], top_shrinking: [] }, tokens: [] }))
      .run();
    for (const [path, routeMarkerRegex] of cases) {
      const documentedSeconds = rowSeconds(routeMarkerRegex);
      const res = await app.fetch(new Request(`https://x${path}`), env);
      expect(res.headers.get('Cache-Control')).toBe(`public, max-age=${documentedSeconds}`);
    }
  });

  // The D1 statement budgets are asserted on each route's own tests; /docs is a contract for API
  // consumers, so it states routes, fields, cache times and prices, not the database internals.
  it('/docs serves no database budgets, tick success rates or collector internals', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    expect(main).not.toContain('D1');
    expect(main).not.toMatch(/statements?\b|≤\d+ rows|in-memory|materializ|watermark|renumbered|onboarding|kill switch|unsuccessful|success rate/i);
    expect(html).toContain('<thead><tr><th>Route</th><th><code>Cache-Control</code></th></tr></thead>');
    expect(html).toContain('<p><code>/health</code> reports <code>live</code> / <code>degraded</code> / <code>paused</code> from the age of the data, not from how often collection succeeds. It is also <code>degraded</code> while a declared ledger gap overlaps the last seven days of blocks; <code>open_gaps</code> counts those gaps.</p>');
    expect(html).toContain('the block up to which this token&#39;s events are included in the aggregates');
  });

  it('/docs uses the pages\' words: transfer is not shown, an unknown kind is "other", impostor is a look-alike', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('<tr><td><code>transfer</code></td><td>not shown: an ordinary transfer between wallets, not issuance</td></tr>');
    expect(html).toContain('<tr><td>any other value</td><td>other: a kind added later that the pages do not know yet</td></tr>');
    expect(html).not.toContain('unexplained');
    // one sentence maps the API value to the pages' word; nowhere else is "impostor" used in prose
    expect(html).toContain('<code>impostor</code> in the API is a look-alike on the pages');
    expect(html.replace(/<code>impostor<\/code>/g, '')).not.toMatch(/impostor/i);
    expect(html).not.toMatch(/split multiplier|ui multiplier/i);
  });
});

// Worst case measured at the 50-event cap with events for a second token: 105 rows read
// (3 statements), 112 with the stock block's readComparison (4 statements, 2026-11-17). The ceiling adds slack.
const PAGE_ROWS_CEILING = 117;

async function seedRobinhoodMultiplier(db: D1Database, address: string, current: string, pending: string | null, day = '2026-10-14') {
  await db
    .prepare('INSERT INTO robinhood_token_multipliers (address, current_multiplier, pending_multiplier, checked_day) VALUES (?, ?, ?, ?)')
    .bind(address, current, pending, day)
    .run();
}

describe("GET /t/:param — the multiplier against Robinhood's published value", () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  async function page(): Promise<string> {
    return (await fetchFresh('https://x/t/ADBE')).text();
  }

  async function seedAdbe(uiMultiplier: string | null = '1001100000000000000') {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { ui_multiplier: uiMultiplier });
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
  }

  it('a match within the tolerance is a passing row, still three statements', async () => {
    await seedAdbe();
    await seedRobinhoodMultiplier(env.DB, ADBE.address, '1001100000500000000', null); // 5e-10 apart
    const { proxy, counts } = budgetDb(env.DB);
    await caches.default.delete('https://x/t/ADBE');
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), { ...env, DB: proxy })).text();
    expect(counts.statements).toBe(4); // + readComparison for the stock block
    expect(counts.rowsRead).toBeLessThanOrEqual(60);
    expect(html).toContain(
      '<section class="list-compare" aria-label="Compared with Robinhood&#39;s token list"><p class="list-compare-h">Compared with Robinhood&#39;s token list</p><ul class="checklist"><li class="check st-adds"><span class="st st-adds st-20" aria-hidden="true">=</span><span class="check-body"><span class="check-t">Multiplier matches Robinhood&#39;s published value</span><span class="check-s">1.0011 on-chain and in Robinhood&#39;s token list, checked 2026-10-14</span></span></li></ul></section>'
    );
    expect(html).toContain('<p class="verdict-line">All checks pass</p>');
  });

  it('a difference is a neutral row with both exact values and a link, and is not counted as a finding', async () => {
    await seedAdbe();
    await seedRobinhoodMultiplier(env.DB, ADBE.address, '1001200000000000000', null);
    const html = await page();
    expect(html).toContain(
      '<li class="check st-differs"><span class="st st-differs st-20" aria-hidden="true">≠</span><span class="check-body"><span class="check-t">Multiplier differs from Robinhood&#39;s published value</span><span class="check-s">On-chain 1.0011, Robinhood&#39;s token list 1.0012, checked 2026-10-14. Not counted as a finding: the list and the contract can be out of step for a while around a corporate action. See <a href="/methodology#multiplier-from-a-second-source">how the two are compared</a></span></span></li>'
    );
    expect(html).toContain('<p class="verdict-line">All checks pass</p>');
    // "All checks pass" heads the token's own four checks; the list comparison sits in its own
    // block after the verdict, never as a "≠" under that line.
    const verdict = html.slice(html.indexOf('<section class="verdict'), html.indexOf('</section>', html.indexOf('<section class="verdict')));
    expect(verdict).not.toContain('Multiplier');
    expect(verdict).not.toContain('st-differs');
    const compare = html.slice(html.indexOf('<section class="list-compare"'), html.indexOf('</section>', html.indexOf('<section class="list-compare"')));
    expect(compare).toContain('Multiplier differs from Robinhood&#39;s published value');
    expect(html.indexOf('<section class="verdict')).toBeLessThan(html.indexOf('<section class="list-compare"'));
    expect(html).not.toMatch(/suspect|suspicious|official|fraud|class="[^"]*red/i);
  });

  it('a pending multiplier is a short informational line on the row', async () => {
    await seedAdbe();
    await seedRobinhoodMultiplier(env.DB, ADBE.address, '1001100000000000000', '1002000000000000000');
    expect(await page()).toContain(
      '<span class="check-s">1.0011 on-chain and in Robinhood&#39;s token list, checked 2026-10-14. Robinhood also lists a pending multiplier of 1.002.</span>'
    );
  });

  it('no row without a stored value, without an on-chain multiplier, or before the migration', async () => {
    await seedAdbe();
    expect(await page()).not.toContain('Robinhood&#39;s published value');

    await seedRobinhoodMultiplier(env.DB, ADBE.address, '1001100000000000000', null);
    await setSummaryColumns(env.DB, 1, { ui_multiplier: null });
    expect(await page()).not.toContain('Robinhood&#39;s published value');

    await env.DB.exec('DROP TABLE robinhood_token_multipliers');
    await setSummaryColumns(env.DB, 1, { ui_multiplier: '1001100000000000000' });
    const res = await fetchFresh('https://x/t/ADBE');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<p class="verdict-line">All checks pass</p>');
    expect(html).not.toContain('Robinhood&#39;s published value');
  });
});

describe('GET /t/:param — checklist, figure, chart, citation', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('three statements; every checklist line, the figure, both charts, activity, read-at and the citation', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await setSummaryColumns(env.DB, 1, { issues_24h: 2, redeems_24h: 1, net_supply_24h: '3000000000000000000', issues_7d: 9, redeems_7d: 4, net_supply_7d: '-1000000000000000000' });
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);

    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/t/ADBE'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(counts.statements).toBe(4); // + readComparison for the stock block
    expect(counts.rowsRead).toBeLessThanOrEqual(60);

    expect(html).toContain('<p class="genuine">Robinhood&#39;s ADBE token, as listed in the <a href="/methodology#registry-and-look-alikes">pegproof registry</a></p>');
    expect(html).not.toContain('The only genuine');
    expect(html).toMatch(/<\/nav>as of block 64,000,000 at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/footer>/);
    expect(html).toContain('<section class="verdict st-adds" aria-label="Checklist"><p class="verdict-line">All checks pass</p>');
    expect(html).toContain('<span class="check-t">Event ledger agrees with a fresh chain read</span>');
    expect(html).not.toContain('Supply matches the on-chain event history');
    expect(html).toContain('<span class="check-t">No open flags</span>');
    expect(html).toContain('<span class="check-t">Ledger complete</span><span class="check-s">No gaps in the last 7 days, checked 5 min ago</span>');
    expect(html).toContain(
      '<span class="check-t">Full history reconciles</span><span class="check-s">Everything minted minus everything burned in the ledger equals the supply at block 64,000,000, checked 20 min ago</span>'
    );
    expect(html).not.toMatch(/first observation/i);
    expect(html).toContain('<p class="tile-fig">246,913,578</p>');
    expect(html).toContain('<figure class="chart" data-chart="shares"');
    expect(html).toContain('No Chainlink price feed for this token, so no value is charted.'); // ADBE has no feed
    expect(html).toContain('id="chart-data"');
    expect(html).toContain('/vendor/uplot-1.6.32/uPlot.iife.min.js');
    expect(html).toContain('<p class="tile-label">Net shares, 24 hours</p><p class="tile-fig"><span class="up">+6</span></p><p class="tile-note">Minted minus burned: 2 issuance transfers and 1 redemption transfer</p>'); // 3 tokens × 2.0 multiplier
    expect(html).toContain('no event observed yet for this token.');
    expect(html).toContain('Figures read at block 64,000,000');
    expect(html).toContain('pegproof, &quot;Adobe');
    expect(html).toContain('href="/t/ADBE/series.csv"');
    expect(html).not.toMatch(/suspect|suspicious|fraud/i);
  });

  it('a token whose full history does not reconcile says so neutrally, in amber, with the difference', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedHistoryProof(env.DB, 1, { status: 'mismatch', diff: '-5000000000000000000', checkedAt: freshIso(now, 20) });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain(
      '<li class="check st-differs"><span class="st st-differs st-20" aria-hidden="true">≠</span><span class="check-body"><span class="check-t">Full history does not reconcile</span><span class="check-s">Difference −5 ADBE: everything minted'
    );
    expect(html).toContain('minus the supply at block 64,000,000; checked 20 min ago. See <a href="/methodology#full-history-reconciliation">how this is checked</a>');
    expect(html).toContain('earlier history may be missing from this chart');
    expect(html).not.toMatch(/suspect|suspicious|fraud|class="[^"]*red/i);
  });

  // ANT on 2026-11-20: "1 finding needs attention / Full history does not reconcile, -27,046.13 ANT" while
  // its history since launch was still loading.
  it('a token whose history is still loading says so as information, not as a finding, before and after its first check', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    await env.DB.prepare(
      "INSERT INTO history_backfill (token_id, state, start_block, next_block, end_block, queued_at, updated_at) VALUES (1, 'queued', 10, 50, 64000000, ?, ?)"
    )
      .bind(freshIso(now, 60), freshIso(now, 5))
      .run();
    const loading =
      '<li class="check st-unchecked"><span class="st st-unchecked st-20" aria-hidden="true"></span><span class="check-body"><span class="check-t">Full history is still loading</span>';
    const before = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(before).toContain(loading);
    expect(before).not.toContain('Full-history check has not run for this token yet');

    await seedHistoryProof(env.DB, 1, { status: 'mismatch', diff: '-5000000000000000000', checkedAt: freshIso(now, 20) });
    const after = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(after).toContain(loading);
    expect(after).not.toContain('Full history does not reconcile');
    expect(after).not.toContain('earlier history may be missing from this chart');
    expect(after).toContain('earlier points may be missing from this chart until it is in');
  });

  it('a check waiting for the ledger, and a check that never ran, say exactly that', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    const never = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(never).toContain('<li class="check st-unchecked"><span class="st st-unchecked st-20" aria-hidden="true"></span><span class="check-body"><span class="check-t">Full-history check has not run for this token yet</span></span></li>');
    expect(never).toContain('<section class="verdict st-unchecked" aria-label="Checklist"><p class="verdict-line">No differences; 1 check has not run yet</p>');
    await seedHistoryProof(env.DB, 1, { status: 'ledger-behind', diff: null, checkedAt: freshIso(now, 20), snapBlock: 64_000_000 });
    expect(await (await fetchFresh('https://x/t/ADBE')).text()).toContain(
      '<span class="check-t">Full-history check is waiting for the ledger</span><span class="check-s">It compares once the ledger reaches block 64,000,000</span>'
    );
  });

  it('price states: a priced token with its feed call, a paused one, and one with no feed', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    await setSummaryColumns(env.DB, 1, { price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0 });
    let html = await (await fetchFresh('https://x/t/NVDA')).text();
    expect(html).toContain('≈ $22.22B'); // 123,456,789 tokens × $180
    expect(html).toContain('from Chainlink, as of 2026-10-05 13:15 UTC');
    expect(html).toContain('0xfeaf968c'); // latestRoundData()
    expect(html).toContain('0x7706ba52'); // oraclePaused()

    await setSummaryColumns(env.DB, 1, { price_paused: 1 });
    html = await (await fetchFresh('https://x/t/NVDA')).text();
    expect(html).toContain('price paused (corporate action)');

    await seedTokenRow(env.DB, 2, ADBE);
    await seedTokenSummary(env.DB, 2, ADBE, now);
    html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('no on-chain price');
    expect(html).toContain('no Chainlink price feed for this token');
  });

  it('zero supply and short history read as such, never 0%, NaN or $0', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { total_supply: '0' });
    await seedTokenSeries(env.DB, 1, {
      ...THREE_DAYS,
      points: [
        ['2026-10-04', 63_000_000, '0', 0, 0],
        ['2026-10-05', 63_500_000, '0', 0, 0],
        ['2026-10-06', 63_900_000, '0', 0, 0],
      ],
    });
    // a live price on a zero supply: the USD estimate would be 0, and must not render as "≈ $0.00"
    await setSummaryColumns(env.DB, 1, { price_answer: '40000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0 });
    let html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('no supply outstanding');
    expect(html).not.toMatch(/NaN|Infinity/);
    expect(html).not.toContain('$0');
    expect(html).not.toContain('−'); // no negative axis tick under an all-zero series
    expect(html).not.toMatch(/<svg(?! class="(?:brand-mark|rose)")/); // no chart: only the brand mark and rosettes
    expect(html).toContain('<figure class="chart" data-chart="shares"><figcaption>Shares outstanding</figcaption><p class="muted">no supply outstanding</p>');
    expect(html).not.toContain('data-chart="usd"'); // ADBE has no feed, so no value chart at all

    await env.DB.exec('DELETE FROM public_token_series');
    await env.DB.exec('DELETE FROM public_token_summary');
    await seedTokenSummary(env.DB, 1, ADBE, now);
    html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('Not enough history for a 7-day change');
  });

  it('a token whose newest measurement is over 2 hours old has an amber ledger line that says how old', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { state_as_of_time: new Date(now - 3 * 60 * 60_000).toISOString() });
    const html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain(
      '<span class="check-t">Ledger not complete</span><span class="check-s">The newest measurement is from 3 h ago, checked 5 min ago</span></span></li>'
    );
  });

  it('open flags turn their checklist lines amber and name the types', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { flags: '["r0b_divergence","rebaseline"]' });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('<span class="check-t">1 open integrity finding</span><span class="check-s">r0b_divergence. See <a href="/methodology#closing-incidents">how findings are closed</a></span>');
    expect(html).toContain('<span class="check-t">Open flag: rebaseline</span><span class="check-s">Under review. See <a href="/methodology#flags">what each flag means</a></span>');
  });

  it('a collection problem is named as ours, not as something wrong with the token', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { flags: '["collector_error"]' });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('<span class="check-t">Collection problem on our side</span><span class="check-s">The latest read of this token failed, so its figures may be late. This clears at the next successful read. See <a href="/methodology#flags">what each flag means</a></span>');
    expect(html).not.toContain('Open flag: collector_error');
  });

  it('says when the multiplier was first observed, below the chart', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenSeries(env.DB, 1, { ...THREE_DAYS, multiplier_from: '2026-10-05' });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('Before 2026-10-05 the multiplier was not recorded, so earlier days use the 2026-10-05 value.');
    expect(html).not.toMatch(/ui multiplier|bucket edge/i);
  });

  it('GET /t/{ticker}/series.csv: two statements, one line per daily point; 404 for an unknown token', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/t/ADBE/series.csv'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toContain('pegproof-ADBE-daily.csv');
    const lines = (await res.text()).trim().split('\r\n');
    expect(lines[0]).toBe('day,block,token_supply_raw,shares,usd_estimate');
    expect(lines[2]).toBe('2026-10-05,63500000,110000000000000000000000000,220000000,26400000000');
    expect(lines.length).toBe(4);
    expect(counts.statements).toBe(2);
    expect(counts.rowsRead).toBeLessThanOrEqual(4);
    expect((await app.fetch(new Request('https://x/t/ZZZZNOTATICKER/series.csv'), env)).status).toBe(404);
  });

  it('row budget at the event cap: more than 50 events for the token and events for another token', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenRow(env.DB, 2, NVDA);
    await seedTokenSummary(env.DB, 2, NVDA, now);
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    for (let i = 0; i < 70; i++) {
      for (const tokenId of [1, 2]) {
        await seedEvent(env.DB, tokenId, { block: 64_000_000 + i, tx_hash: `0xcap${tokenId}-${i}`, log_index: 0, from_addr: TREASURY_ADDR, to_addr: HOLDER_ADDR, value: '1000000000000000000', kind: 'issue' });
      }
    }
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/t/ADBE'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(((await res.text()).match(/robinhoodchain\.blockscout\.com\/tx\//g) ?? []).length).toBe(50);
    expect(counts.statements).toBe(4); // + readComparison for the stock block
    expect(counts.rowsRead).toBeLessThanOrEqual(PAGE_ROWS_CEILING);
  });

  it('a zero-supply token with a live price: no "$0", and the live point is not drawn', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now, { total_supply: '0' });
    await setSummaryColumns(env.DB, 1, { price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0 });
    await seedTokenSeries(env.DB, 1, { ...THREE_DAYS, points: [['2026-10-05', 63_500_000, '110000000000000000000000000', 220_000_000, 26_400_000_000], ['2026-10-06', 63_900_000, '0', 0, null]] });
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).not.toContain('$0');
    expect(html).toContain('no supply outstanding');
  });

  it('a mismatch smaller than the digits shown prints the exact figure; a missing difference prints a dash', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedHistoryProof(env.DB, 1, { status: 'mismatch', diff: '1', checkedAt: freshIso(now, 20) });
    let html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('Difference 0.000000000000000001 ADBE:');
    expect(html).not.toMatch(/Difference 0 ADBE/);
    await env.DB.exec('DELETE FROM token_history_proof');
    await seedHistoryProof(env.DB, 1, { status: 'mismatch', diff: null, checkedAt: freshIso(now, 20) });
    html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('<span class="check-s">Difference —: everything minted');
  });

  it('the supply equation on a stock page: figures only when it compared at the shown block; "≠" and dashed otherwise', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
    const summary = (await readTokenPageSummary(env.DB, ADBE.address))!;
    const entry = REGISTRY.find((e) => e.address.toLowerCase() === ADBE.address.toLowerCase())!;
    const top = '<section class="stock-top"><h1>Adobe</h1></section>';
    const eq = (h: string) => h.slice(h.indexOf('<div class="sup-eq">'), h.indexOf('<div class="token-grid">'));
    const same = eq(renderTokenPage(entry, { ...summary, history_snap_block: summary.state_as_of_block }, [], [], new Date(now), { stockTop: top }));
    expect(same).toContain('<span class="st st-adds st-44" aria-hidden="true">=</span>');
    expect(same.match(/<span class="eq-num">/g)).toHaveLength(2);
    expect(same).toContain('compared at block');
    const older = eq(renderTokenPage(entry, { ...summary, history_snap_block: 63_000_000 }, [], [], new Date(now), { stockTop: top }));
    expect(older).not.toContain('eq-num');
    expect(older).toContain('compared at block 63,000,000');
    const differs = eq(renderTokenPage(entry, { ...summary, history_status: 'mismatch', history_diff: '5' }, [], [], new Date(now), { stockTop: top }));
    expect(differs).toContain('<span class="st st-differs st-44" aria-hidden="true">≠</span>');
    expect(differs).toContain('Difference ');
    const behind = eq(renderTokenPage(entry, { ...summary, history_status: 'ledger-behind', history_diff: null }, [], [], new Date(now), { stockTop: top }));
    expect(behind).toContain('<span class="st st-unchecked st-44" aria-hidden="true"></span>');
    expect(behind).toContain('Waiting for the ledger');
    // Without a stock top the token keeps its own title and no equation.
    const alone = renderTokenPage(entry, summary, [], [], new Date(now), {});
    expect(alone).toContain('<h1 class="ticker">ADBE</h1>');
    expect(alone).not.toContain('class="sup-eq"');
  });

  it('degenerate history rows: no empty parentheses, no block 0', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
    const summary = (await readTokenPageSummary(env.DB, ADBE.address))!;
    const entry = REGISTRY.find((e) => e.address.toLowerCase() === ADBE.address.toLowerCase())!;
    const match = renderTokenPage(entry, { ...summary, history_checked_at: null }, [], [], new Date(now), {});
    expect(match).toContain('equals the supply at block 64,000,000</span></span></li>');
    expect(match).not.toMatch(/supply \(\)/);
    const unknownBlock = renderTokenPage(entry, { ...summary, history_checked_at: null, history_snap_block: null }, [], [], new Date(now), {});
    expect(unknownBlock).toContain('equals the measured supply</span></span></li>');
    expect(unknownBlock).not.toContain('block 0');
    const behind = renderTokenPage(entry, { ...summary, history_status: 'ledger-behind', history_snap_block: null }, [], [], new Date(now), {});
    expect(behind).toContain('<span class="check-t">Full-history check is waiting for the ledger</span></span></li>');
    expect(behind).not.toContain('block 0');
  });

  it('the live point is drawn only after the last daily point', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    // the newest measurement is earlier in the day than the last daily point's day start
    await seedTokenSummary(env.DB, 1, ADBE, now, { state_as_of_time: '2026-10-05T12:00:00.000Z' });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    const island = JSON.parse(html.match(/<script type="application\/json" id="chart-data">([\s\S]*?)<\/script>/)![1]);
    expect(island.shares.x.length).toBe(3);
  });

  it('look-alikes: a line under the address, the anchor, and a collapse above 4', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    const impostors = IMPOSTORS.filter((i) => i.mimics?.toLowerCase() === NVDA.address.toLowerCase());
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).toContain(
      `<p class="lk-line">${impostors.length} other contract${impostors.length === 1 ? ' uses' : 's use'} the NVDA ticker. <a href="#look-alikes">Compare addresses</a></p>`
    );
    // under the address, in the headline, not in the checklist
    expect(html.indexOf('class="lk-line"')).toBeGreaterThan(html.indexOf('class="addr"'));
    expect(html.indexOf('class="lk-line"')).toBeLessThan(html.indexOf('class="checklist"'));
    expect(html).not.toMatch(/<span class="check-t">\d+ look-alike/);
    // Under the stock block the section is folded; the fold carries the anchor the line links to.
    expect(html).toContain('<details class="fold" id="look-alikes"><summary class="fold-h">Look-alikes of Robinhood&#39;s NVDA</summary>');
    expect(html).toContain('<section class="card"><div class="card-head"><h2>Look-alikes</h2>');
    // up to 4 look-alikes are shown; the rest collapse
    if (impostors.length > 4) expect(html).toContain(`<summary>Show ${impostors.length - 4} more look-alike contract${impostors.length === 5 ? '' : 's'}</summary>`);
    else expect(html).not.toContain('<details class="lk-more">');

    const summary = (await readTokenPageSummary(env.DB, NVDA.address))!;
    const entry = REGISTRY.find((e) => e.address.toLowerCase() === NVDA.address.toLowerCase())!;
    const many = Array.from({ length: 6 }, (_, i) => ({ ...impostors[0], address: `0x${String(i + 1).padStart(40, '0')}` }));
    const collapsed = renderTokenPage(entry, summary, [], many, new Date(now), {});
    expect(collapsed).toContain('<summary>Show 2 more look-alike contracts</summary>');
    expect(collapsed).toContain('6 other contracts use the NVDA ticker');
  });

  it('a first day with no supply leaves nothing about a first observation on the page', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenSeries(env.DB, 1, { ...THREE_DAYS, points: [['2026-10-04', 63_000_000, '0', 0, null], ...THREE_DAYS.points.slice(1)] });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).not.toMatch(/first observation/i);
    expect(html).toContain('<p class="tile-note">Not enough history for a 7-day change. <a href="#verify">Exact figure</a></p>');
  });
});

describe('GET / — the report layout', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  const aggregates = {
    total_usd: 1_234_567, priced_tokens: 1, measured_7d: 2, grew_7d: 1, shrank_7d: 1, flat_7d: 0,
    top_growing: [{ ticker: 'ADBE', change_7d_pct: 12.34 }], top_shrinking: [{ ticker: 'JNJ', change_7d_pct: -5 }],
  };
  const figures = (over: Record<string, unknown> = {}) => ({
    ticker: 'X', supply: 1000, price_usd: 1234.567, price_updated_at: 1791206126, price_paused: false,
    usd: 1_234_567, change_7d_pct: 12.34, change_30d_pct: null, ...over,
  });
  const matched = (now: number) => ({ status: 'match' as const, diff: '0', checked_at: freshIso(now, 20) });

  it('leads with the label and sentence, then the three tiles, the read-at line, the total value and the movers', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry({ token_id: 1, ...ADBE, figures: figures({ ticker: 'ADBE' }), history: matched(now) }, now),
        tokenEntry({ token_id: 2, ...JNJ, figures: figures({ ticker: 'JNJ', usd: null, price_usd: null, change_7d_pct: -5 }), history: matched(now) }, now),
      ],
      {
        referenceMs: now,
        extra: {
          aggregates,
          sentence: 'Over the last 7 days, the biggest rise in supply was ADBE +12.3% and the biggest fall JNJ −5.0%.',
          history: { total: 2, match: 2, mismatch: 0, ledger_behind: 0, checked_at: freshIso(now, 20) },
        },
      }
    );
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('<p class="lead">Over the last 7 days, the biggest rise in supply was ADBE +12.3% and the biggest fall JNJ −5.0%.</p>');
    expect(html).not.toContain('This week');
    expect(html).toContain(
      '<div class="tile ok" data-tile="history"><p class="tile-label">Full history reconciles</p><p class="tile-fig">2 / 2</p><p class="tile-note">Everything minted minus everything burned in the ledger equals the supply, for each token. Checked 20 min ago. <a href="/methodology#full-history-reconciliation">How this is checked</a></p></div>'
    );
    expect(html).toContain(
      '<div class="tile ok" data-tile="incidents"><p class="tile-label">Open findings</p><p class="tile-fig">0</p><p class="tile-note">Ledger complete, updated 5 min ago</p></div>'
    );
    expect(html).toContain('<div class="tile" data-tile="value"><p class="tile-label">Total value estimate</p><p class="tile-fig">≈ $1.23M</p><p class="tile-note">Chainlink prices, covering 1 of 2 tokens</p></div>');
    // Chainlink is named once, in the tile note; the chart caption does not repeat it or stack "≈" with "estimate".
    expect(html.match(/Chainlink/g)!.length).toBe(1);
    expect(html).toContain('<figcaption>Daily, in US dollars</figcaption>');
    expect(html).not.toContain('class="tile warn"');
    expect(html).toContain('<p class="read-at mono muted">Read at block 64,000,000, 5 min ago</p>');
    expect(html).toMatch(/<\/nav>as of block 64,000,000 at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/footer>/);
    const order = ['<p class="lead">', '<div class="tiles">', 'class="read-at mono', '<h2>Total value estimate</h2>', 'id="wk-movers"', 'id="tokens"'].map((s) => html.indexOf(s));
    expect(order.every((v, i) => v > -1 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(html).not.toContain('Figures read at block');
    expect(html).toContain('≈ $1.23M');
    expect(html).toContain('covering 1 of 2 tokens');
    expect(html).toContain('<a class="mv" href="/t/ADBE"><span class="mv-rk">1</span>');
    expect(html).toContain('<span class="mv-main up">+12.3%</span>');
    expect(html).toContain('<a class="mv" href="/t/JNJ"><span class="mv-rk">1</span>');
    expect(html).toContain('<span class="mv-main down">−5.0%</span>');
    expect(html).toContain('id="tokens"');
  });

  it('an open incident or a token that does not reconcile turns its tile amber; the ledger gap is stated as text', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry({ token_id: 1, ...ADBE, history: { status: 'mismatch', diff: '-1', checked_at: freshIso(now, 20) } }, now),
        tokenEntry({ token_id: 2, ...JNJ, ledger_coverage_24h: 'gap' }, now),
        tokenEntry({ token_id: 3, ...VTI, flags: ['r0a_divergence', 'rebaseline'] }, now), // rebaseline is not an R0 incident
      ],
      {
        referenceMs: now,
        extra: { history: { total: 1, match: 0, mismatch: 1, ledger_behind: 0, checked_at: freshIso(now, 20) } },
      }
    );
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('<div class="tile warn" data-tile="history">');
    expect(html).toContain(
      '<div class="tile warn" data-tile="incidents"><p class="tile-label">Open findings</p><p class="tile-fig">1</p><p class="tile-note">Ledger gap for 1 token, updated 5 min ago</p></div>'
    );
    expect(html).toContain('Everything minted minus everything burned in the ledger equals the supply, for each token. 1 does not reconcile.');
    expect(html).toContain('<td class="col-note"><span class="note-warn">does not reconcile</span></td>');
    expect(html).not.toMatch(/suspect|suspicious|fraud/i);
  });

  it('states zero supply, a paused price and a missing price instead of numbers, never $0', async () => {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [
        tokenEntry({ token_id: 1, ...ADBE, total_supply: '0', figures: figures({ supply: 0, usd: 0, change_7d_pct: null }) }, now),
        tokenEntry({ token_id: 2, ...JNJ, figures: figures({ price_paused: true, usd: null }) }, now),
        tokenEntry({ token_id: 3, ...VTI, figures: figures({ price_usd: null, usd: null, change_7d_pct: null }) }, now),
      ],
      { referenceMs: now }
    );
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('no supply outstanding');
    expect(html).toContain('price paused');
    expect(html).toContain('no on-chain price');
    expect(html).toContain('<span class="muted">not enough history</span>');
    expect(html).not.toMatch(/\bNaN\b|Infinity/);
    expect(html).not.toContain('$0');
  });

  it('with no priced token the total says so, and no $0 appears in the figure or the chart', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE, figures: figures({ price_usd: null, usd: null }) }, now)], {
      referenceMs: now,
      extra: { aggregates: { ...aggregates, priced_tokens: 0, total_usd: 0 } },
    });
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('no on-chain price for any token yet');
    expect(html).not.toContain('$0');
  });

  it('a zero-supply token sorts with the unpriced group, by shares, not among the priced ones', async () => {
    const now = Date.now();
    const fig = (usd: number | null, supply: number) => ({ ticker: 'X', supply, price_usd: 1, price_updated_at: null, price_paused: false, usd, change_7d_pct: null, change_30d_pct: null });
    await seedSnapshot(
      env.DB,
      [
        tokenEntry({ token_id: 1, ...ADBE, total_supply: '0', figures: fig(0, 0) }, now),
        tokenEntry({ token_id: 2, ...JNJ, figures: fig(5, 1) }, now),
        tokenEntry({ token_id: 3, ...VTI, total_supply: '9000000000000000000000000', figures: fig(null, 1) }, now),
      ],
      { referenceMs: now }
    );
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    const idx = (t: string) => html.indexOf(`<a href="/t/${t}">${t}</a></td>`);
    expect(idx('JNJ')).toBeLessThan(idx('VTI'));
    expect(idx('VTI')).toBeLessThan(idx('ADBE'));
  });

  it('points "Cite this page" at the latest weekly report, and has no cite section before one exists', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE }, now)], { referenceMs: now });
    // The answers block asks "Can tokens be frozen or taken?"; the report wording is what must stay out.
    // The answers live in the control block and in the head's rosette (its slices are titled by question).
    const outsideAnswers = (h: string) => h.replace(/<section id="control"[\s\S]*?<\/section>/, '').replace(/<svg class="rose"[\s\S]*?<\/svg>/g, '');
    let html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).not.toContain('Cite this page');
    expect(outsideAnswers(html)).not.toContain('frozen');
    await env.DB.prepare(
      "INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES ('2026-w41', '{}', 1, 1, 'f', NULL)"
    ).run();
    html = await (await fetchFresh('https://x/robinhood')).text();
    expect(html).toContain('pegproof, &quot;Weekly report 2026-w41&quot;, https://x/reports/2026-w41, CC-BY-4.0');
    expect(html).toContain('<p>To cite these figures, use the weekly report for <a href="/reports/2026-w41">2026-w41</a>.</p>');
    expect(outsideAnswers(html)).not.toContain('frozen');
  });

  it('draws the total-value chart from the daily history plus the live total, and a sparkline per token', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE, figures: figures() }, now)], { referenceMs: now, extra: { aggregates } });
    await env.DB.prepare("INSERT INTO public_site_series (id, json, built_day) VALUES (1, ?, '2026-10-06')")
      .bind(JSON.stringify({ built_day: '2026-10-06', sparklines: { [ADBE.address]: [1, 2, 3] }, total_usd: [['2026-10-05', 1_000_000, 1]] }))
      .run();
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('<figure class="chart" data-chart="total"');
    expect(html).toContain('<svg class="spark"');
    expect(html).toContain('id="chart-data"');
  });

  it('GET /tokens.csv: one statement, a header and one line per token, as an attachment', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE, figures: figures() }, now), tokenEntry({ token_id: 2, ...JNJ }, now)], { referenceMs: now });
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/tokens.csv'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="pegproof-tokens.csv"');
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(2);
    const lines = (await res.text()).trim().split('\r\n');
    expect(lines[0]).toBe('ticker,name,address,token_supply_raw,ui_multiplier,shares,price_usd,price_updated_at,usd_estimate,change_7d_pct,state_as_of_block,state_as_of_time,full_history');
    expect(lines.length).toBe(3);
    expect(lines[1].startsWith('ADBE,Adobe')).toBe(true);
  });

  it('GET /tokens.csv without a snapshot is a header-only file', async () => {
    const res = await app.fetch(new Request('https://x/tokens.csv'), env);
    expect(res.status).toBe(200);
    expect((await res.text()).trim().split('\r\n').length).toBe(1);
  });
});

// Worst case measured with 194 tokens in the snapshot (one JSON row however many tokens it
// carries), the site series row and 30 report weeks: 3 rows read, 2 statements; the bound
// of 4 leaves headroom for a correction row.
/** /robinhood reads the comparison data (≤ 20 rows in a quiet database, as / ) and the extras (≤ 4). */
const HOME_ROWS_CEILING = 24;

describe('GET / — budget at full size', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('194 tokens, a site series row and 30 report weeks still cost two statements', async () => {
    const now = Date.now();
    const tokens = Array.from({ length: 194 }, (_, i) =>
      tokenEntry({ token_id: i + 1, address: `0x${(i + 1).toString(16).padStart(40, '0')}`, ticker: `T${i}` }, now)
    );
    await seedSnapshot(env.DB, tokens, { referenceMs: now });
    await env.DB.prepare("INSERT INTO public_site_series (id, json, built_day) VALUES (1, ?, '2026-10-06')")
      .bind(JSON.stringify({ built_day: '2026-10-06', sparklines: {}, total_usd: [] }))
      .run();
    for (let w = 1; w <= 30; w++) {
      await env.DB.prepare("INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES (?, '{}', 1, 1, 'f', NULL)")
        .bind(`2026-w${String(w).padStart(2, '0')}`)
        .run();
    }
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/robinhood'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(counts.statements).toBe(2);
    expect(counts.rowsRead).toBeLessThanOrEqual(HOME_ROWS_CEILING);
    expect(await res.text()).toContain('2026-w30');
  });

  it('/robinhood names its largest tokens once, in the table, largest first; the address check stands alone', () => {
    const now = Date.now();
    const tokens = REGISTRY.slice(0, 10).map((e, i) =>
      tokenEntry({ token_id: i + 1, address: e.address, ticker: e.ticker, figures: { ticker: e.ticker, supply: 1000, price_usd: 1, price_updated_at: 1, price_paused: false, usd: (i + 1) * 1000, change_7d_pct: i + 1, change_30d_pct: null } }, now)
    );
    const html = renderIndexPage({ as_of_time: freshIso(now), as_of_block: 64_000_000, last_event_block: 64_000_000, tokens }, new Date(now), undefined, undefined, { head: '<h1>Robinhood</h1>', control: '', events: '' });
    expect(html).not.toContain('<ol class="largest">');
    expect(html).not.toContain('Largest by value estimate');
    const rows = [...html.matchAll(/<tr data-search="([^ "]+)/g)].map((m) => m[1]);
    expect(rows[0]).toBe(REGISTRY[9]!.ticker.toLowerCase());
  });

  it('/robinhood: under the address check, the two full lists, every token and the still-blocked addresses', () => {
    const now = Date.now();
    const tokens = REGISTRY.slice(0, 3).map((e, i) => tokenEntry({ token_id: i + 1, address: e.address, ticker: e.ticker, figures: undefined }, now));
    const snap = { as_of_time: freshIso(now), as_of_block: 64_000_000, last_event_block: 64_000_000, tokens };
    const parts = { head: '<h1>Robinhood</h1>', control: '', events: '' };
    const html = renderIndexPage({ ...snap, control: { ...RECORD, read_at: freshIso(now) } }, new Date(now), undefined, undefined, parts);
    const its = html.slice(html.indexOf('<section id="its-tokens"'), html.indexOf('</section>', html.indexOf('id="check"') + 1) + 400);
    expect(its).toContain('<div class="tok-links"><a class="tok-link" href="/robinhood/tokens"><b>All 3 tokens</b><span>Value, shares and 7 days for each, with filter, sort and CSV</span></a><a class="tok-link" href="/robinhood/blocked"><b>The 175 blocked addresses</b><span>Still blocked, each with its transaction</span></a></div>');
    // Before the record of use is read there is no count to link.
    expect(renderIndexPage(snap, new Date(now), undefined, undefined, parts)).toContain('<div class="tok-links"><a class="tok-link" href="/robinhood/tokens"><b>All 3 tokens</b><span>Value, shares and 7 days for each, with filter, sort and CSV</span></a></div>');
  });

  it('/robinhood: the largest tokens and who grew or shrank are one card with two views, largest first', () => {
    const now = Date.now();
    const tokens = REGISTRY.slice(0, 25).map((e, i) =>
      tokenEntry({ token_id: i + 1, address: e.address, ticker: e.ticker, figures: { ticker: e.ticker, supply: 1000, price_usd: 1, price_updated_at: 1, price_paused: false, usd: (i + 1) * 1000, change_7d_pct: i - 12, change_30d_pct: null } }, now)
    );
    const html = renderIndexPage({ as_of_time: freshIso(now), as_of_block: 64_000_000, last_event_block: 64_000_000, tokens }, new Date(now), undefined, undefined, { head: '<h1>Robinhood</h1>', control: '', events: '<section id="happened"></section>' });
    const at = html.indexOf('<section class="card mv-card all-tokens" id="all-tokens">');
    expect(at).toBeGreaterThan(-1);
    const card = html.slice(at, html.indexOf('<section id="happened"'));
    expect(card).toContain('<input class="sw-in" type="radio" name="wk-view" id="wk-largest" checked>');
    expect(card).toContain('<label for="wk-largest" class="seg-btn">Largest by value</label><label for="wk-movers" class="seg-btn">Who grew, who shrank</label>');
    expect(card.indexOf('class="wk-panel wk-largest"')).toBeLessThan(card.indexOf('class="wk-panel wk-movers"'));
    expect((card.match(/<tr data-search=/g) ?? []).length).toBe(20);
    expect(card).toContain('class="mv-list');
    expect(html, 'one card, no second one').not.toContain('id="movers"');
    expect(html).not.toContain('<h2>Who grew, who shrank</h2>');
  });

  it('/robinhood shows the 20 largest in its table and links all of them at /robinhood/tokens', () => {
    const now = Date.now();
    const tokens = REGISTRY.slice(0, 25).map((e, i) =>
      tokenEntry({ token_id: i + 1, address: e.address, ticker: e.ticker, figures: { ticker: e.ticker, supply: 1000, price_usd: 1, price_updated_at: 1, price_paused: false, usd: (i + 1) * 1000, change_7d_pct: i + 1, change_30d_pct: null } }, now)
    );
    const html = renderIndexPage({ as_of_time: freshIso(now), as_of_block: 64_000_000, last_event_block: 64_000_000, tokens }, new Date(now), undefined, undefined, { head: '<h1>Robinhood</h1>', control: '', events: '' });
    expect((html.match(/<tr data-search=/g) ?? []).length).toBe(20);
    // Every token's page and the CSV are linked once, under the address check; the card does not repeat them.
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    expect(main.match(/href="\/robinhood\/tokens"/g)).toHaveLength(1);
    expect(main).not.toContain('tokens.csv');
    expect(main).not.toContain('See all 25');
    expect(html).not.toContain('id="token-filter"');
    const page = renderTokensPage({ as_of_time: freshIso(now), as_of_block: 64_000_000, last_event_block: 64_000_000, tokens }, new Date(now), NO_HOME_EXTRAS);
    expect((page.match(/<tr data-search=/g) ?? []).length).toBe(25);
    expect(page).toContain('id="token-filter"');
  });

  // Pages round, plan 2: /robinhood was 505,885 bytes on 2026-11-27, most of it its events.
  // The full table and the blocked list live on their own pages: /robinhood was 456,539 bytes before them.
  it('with every registry token, /robinhood stays under 250,000 characters', async () => {
    const now = Date.now();
    const tokens = REGISTRY.map((e, i) => tokenEntry({ token_id: i + 1, address: e.address, ticker: e.ticker }, now));
    await seedSnapshot(env.DB, tokens, { referenceMs: now });
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain(`<b>All ${REGISTRY.length} tokens</b>`);
    expect(html.length).toBeLessThan(250_000);
  });
});

describe('GET /t/:param — headline, tiles and verdict', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  const fresh = (now: number) => ({ status: 'match', diff: '0', checkedAt: freshIso(now, 20) });

  it('the headline: full name as a label, the ticker, the full address, the genuine-contract line', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    const entry = REGISTRY.find((e) => e.address === ADBE.address)!;
    // On a stock's page the stock is the one title; the token opens its own section.
    expect(html).toContain(`<div class="token-head">\n<div class="hero-id">\n<h2 id="monitored-h">Robinhood ADBE, monitored by pegproof</h2>`);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).not.toContain('<h1 class="ticker">');
    // No all-caps eyebrow over the sections: the h2 says it.
    expect(html).toContain('id="verify"');
    expect(html).not.toContain('<p class="label">Verify it yourself</p>');
    expect(html).toContain(`<code class="addr-full">${ADBE.address}</code>`);
    expect(html).toContain('<p class="genuine">Robinhood&#39;s ADBE token, as listed in the <a href="/methodology#registry-and-look-alikes">pegproof registry</a></p>');
    expect(html.indexOf('<section class="card token-main"')).toBeLessThan(html.indexOf('<section class="card token-charts"'));
  });

  it('shares: 2 decimals in the tile, every decimal and the formula under "Verify it yourself"', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { total_supply: '123456789123456789123456789', ui_multiplier: '1000000000000000000' });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain(
      '<div class="tile" data-tile="shares"><p class="tile-label">Shares outstanding</p><p class="tile-fig">123,456,789.12</p><p class="tile-note">Not enough history for a 7-day change. <a href="#verify">Exact figure</a></p></div>'
    );
    const verifyAt = html.indexOf('id="verify"');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(html.slice(verifyAt)).toContain(
      'Exact shares outstanding: 123,456,789.123456789123456789 <span class="muted">(× 1; shares outstanding = totalSupply × uiMultiplier / 1e18)</span>'
    );
    expect(html.slice(0, verifyAt)).not.toContain('123,456,789.123456789123456789');
  });

  it('the shares tile colours a 7-day rise and fall', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await setSummaryColumns(env.DB, 1, { supply_7d_ago: '100000000000000000000000000' });
    let html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('<p class="tile-note"><span class="up">+23.5%</span> over 7 days. ');
    await setSummaryColumns(env.DB, 1, { supply_7d_ago: '200000000000000000000000000' });
    html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('<p class="tile-note"><span class="down">−38.3%</span> over 7 days. ');
  });

  it('every check passing reads "All checks pass" in a green-banded box', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedHistoryProof(env.DB, 1, fresh(now));
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('<section class="verdict st-adds" aria-label="Checklist"><p class="verdict-line">All checks pass</p><p class="verdict-sub">Read at block 64,000,000, 5 min ago</p><ul class="checklist">');
  });

  it('one failing check reads "1 finding needs attention", amber, never red', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { state_as_of_time: new Date(now - 3 * 60 * 60_000).toISOString() });
    await seedHistoryProof(env.DB, 1, fresh(now));
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('<section class="verdict st-differs" aria-label="Checklist"><p class="verdict-line">1 finding needs attention</p>');
    expect(html).not.toMatch(/suspect|suspicious|fraud|class="[^"]*red/i);
  });

  it('several failing checks are counted', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { flags: '["r0b_divergence","rebaseline"]' });
    await seedHistoryProof(env.DB, 1, fresh(now));
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('<p class="verdict-line">2 findings need attention</p>');
  });

  it('look-alikes are not a check of this token: the checklist holds only its own four, and the verdict counts them', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    await seedHistoryProof(env.DB, 1, fresh(now));
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).toContain('<p class="verdict-line">All checks pass</p>');
    const list = html.slice(html.indexOf('<ul class="checklist">'), html.indexOf('</ul>', html.indexOf('<ul class="checklist">')));
    expect(list.match(/<li class="check /g)!.length).toBe(4);
    expect(list).not.toContain('check warn');
  });

  it('verdictLine wording', () => {
    expect(verdictLine(0)).toBe('All checks pass');
    expect(verdictLine(1)).toBe('1 finding needs attention');
    expect(verdictLine(3)).toBe('3 findings need attention');
    expect(verdictLine(0, 1)).toBe('No differences; 1 check has not run yet');
    expect(verdictLine(0, 2)).toBe('No differences; 2 checks have not run yet');
    expect(verdictLine(1, 1)).toBe('1 finding needs attention');
  });

  it('chart notes sit inside the chart frame, under the chart', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    const fig = html.slice(html.indexOf('<figure class="chart" data-chart="shares"'));
    const figure = fig.slice(0, fig.indexOf('</figure>'));
    expect(figure.indexOf('</svg>')).toBeLessThan(figure.indexOf('<p class="muted chart-note">'));
    expect(figure).toContain('One point per UTC day; the last point is the latest reading.');
    expect(figure).not.toContain('bucket');
  });

  it('a token never snapshotted, or with no observed multiplier, says so in its tiles and its exact line', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { state_as_of_block: null, state_as_of_time: null, total_supply: null, ui_multiplier: null });
    let html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('<p class="tile-fig"><span class="muted">not measured yet</span></p>');
    expect(html).not.toMatch(/never snapshotted|never measured|No figures have been read/);
    expect(html).toContain('read at block — (not measured yet)');
    expect(html).toContain('<div class="tile" data-tile="7d"><p class="tile-label">Net shares, 7 days</p><p class="tile-fig">0</p>');
    expect(html).toContain('<p class="verdict-sub">Not measured yet</p>');
    expect(html).toContain('Exact shares outstanding: <span class="muted">not measured yet</span>');
    expect(html).toContain('<p class="muted">Not measured yet, so there is nothing to compare; the calls below read the newest block.</p>');
    expect(html).not.toMatch(/NaN|Infinity/);

    await env.DB.exec('DELETE FROM public_token_summary');
    await seedTokenSummary(env.DB, 1, ADBE, now, { ui_multiplier: null });
    html = await (await fetchFresh('https://x/t/ADBE')).text();
    expect(html).toContain('<p class="tile-fig">123,456,789</p><p class="tile-note">Token supply (multiplier not observed), not enough history for a 7-day change. <a href="#verify">Exact figure</a></p>');
    expect(html).toContain('Exact shares outstanding: 123,456,789 <span class="muted">(multiplier not observed)</span>');
  });

  it('the events table scrolls inside its own container', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedEvent(env.DB, 1, { block: 64_000_001, tx_hash: '0xtx1', log_index: 0, from_addr: HOLDER_ADDR, to_addr: ZERO_ADDR, value: '500000000000000000', kind: 'burn' });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain('<div class="table-scroll"><table class="ev">');
  });
});

describe('GET / — tiles before the first checks', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('before the first full-history check and before aggregates, the tiles say so, with no band and no NaN', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE }, now)], { referenceMs: now });
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain(
      '<div class="tile" data-tile="history"><p class="tile-label">Full history reconciles</p><p class="tile-fig"><span class="muted">—</span></p><p class="tile-note">The full-history check has not run yet. <a href="/methodology#full-history-reconciliation">How this is checked</a></p></div>'
    );
    expect(html).toContain('<div class="tile" data-tile="value"><p class="tile-label">Total value estimate</p><p class="tile-fig"><span class="muted">—</span></p><p class="tile-note">Not computed yet.</p></div>');
    expect(html).toContain('<p class="lead">Not enough history yet to compare supply week over week.</p>');
    expect(html).not.toMatch(/\bNaN\b|Infinity/);
  });

  it('a ledger gap alone, on fresh data, leaves the incidents tile green and states the gap', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...JNJ, ledger_coverage_24h: 'gap' }, now)], { referenceMs: now });
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('<div class="tile ok" data-tile="incidents"><p class="tile-label">Open findings</p><p class="tile-fig">0</p><p class="tile-note">Ledger gap for 1 token, updated 5 min ago</p></div>');
  });

  it('no priced token: the value tile says so and no $0 appears', async () => {
    const now = Date.now();
    await seedSnapshot(env.DB, [tokenEntry({ token_id: 1, ...ADBE }, now)], {
      referenceMs: now,
      extra: { aggregates: { total_usd: 0, priced_tokens: 0, measured_7d: 0, grew_7d: 0, shrank_7d: 0, flat_7d: 0, top_growing: [], top_shrinking: [] } },
    });
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    expect(html).toContain('<p class="tile-fig"><span class="muted">—</span></p><p class="tile-note">no on-chain price for any token yet</p>');
    expect(html).not.toContain('$0');
  });
});

describe('GET /docs — reading layout', () => {
  it('opens with a serif heading in the reading column; code on the surface colour, bordered, 13.5 px mono; every table scrolls inside itself', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('<main id="main" class="reading">\n<h1>API docs</h1>');
    const pre = /\npre \{([^}]*)\}/.exec(PAGE_CSS)![1];
    expect(pre).toContain('background: var(--surface); border: 1px solid var(--border)');
    expect(pre).toContain("font-family: 'IBM Plex Mono', ui-monospace");
    expect(pre).toContain('font-size: 13.5px');
    expect(pre).toContain('overflow-x: auto');
    const tables = html.match(/<table\b/g)!.length;
    expect(tables).toBeGreaterThan(3);
    expect(html.match(/<div class="table-scroll">\s*<table\b/g)!.length).toBe(tables);
  });
});

describe('GET /t/:param/verify.sh', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('a POSIX sh script pinned to the snapshot block, built from the summary statement alone', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    await setSummaryColumns(env.DB, 1, { price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0 });
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/t/NVDA/verify.sh'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(counts.statements).toBe(1); // readTokenPageSummary, the token page's own summary statement
    expect(counts.rowsRead).toBeLessThanOrEqual(4);
    const body = await res.text();
    expect(body.startsWith('#!/bin/sh\n')).toBe(true);
    expect(body).toContain(`TOKEN=${NVDA.address}`);
    expect(body).toContain('BLOCK=64000000');
    expect(body).toContain('BLOCK_HEX=0x3d09000');
    expect(body).toContain("compare 'totalSupply()' 123456789000000000000000000 \"$SUPPLY\"");
    expect(body).toContain("compare 'uiMultiplier()' 2000000000000000000 \"$MULT\"");
    expect(body).toContain("compare 'oraclePaused()' false \"$PAUSED\"");
    expect(body).toContain("compare 'latestRoundData() answer, on the Chainlink feed' 18000000000 \"$ANSWER\"");
    expect(body).toMatch(/^FEED=0x[0-9a-f]{40}$/m);
  });

  it('an unknown ticker, an impostor address and a token never snapshotted get a 404 in plain text', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { state_as_of_block: null, state_as_of_time: null, total_supply: null, ui_multiplier: null });
    for (const path of ['/t/ZZZZNOTATICKER/verify.sh', `/t/${IMPOSTORS[0].address}/verify.sh`, '/t/ADBE/verify.sh', '/t/JNJ/verify.sh']) {
      const res = await app.fetch(new Request(`https://x${path}`), env);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('Content-Type'), path).toContain('text/plain');
      expect(await res.text(), path).not.toContain('#!/bin/sh');
    }
    expect(await (await app.fetch(new Request('https://x/t/ADBE/verify.sh'), env)).text()).toBe('ADBE is not measured yet, so there is nothing to check.');
  });
});

describe('GET /t/:param — the rich layout', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  const fresh = (now: number) => ({ status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
  const after = (html: string, marker: string) => html.slice(html.indexOf(marker));
  const section = (html: string, id: string) => {
    const s = after(html, `id="${id}"`);
    return s.slice(0, s.indexOf('</section>'));
  };

  async function nvdaPriced(now: number) {
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    await setSummaryColumns(env.DB, 1, {
      price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0,
      issues_24h: 2, redeems_24h: 1, net_supply_24h: '3000000000000000000', issues_7d: 9, redeems_7d: 4, net_supply_7d: '-1000000000000000000',
    });
    await seedHistoryProof(env.DB, 1, fresh(now));
  }

  it('hero: the full address with a copy button hidden until JavaScript, the genuine line, three actions and the section nav', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain(
      `<p class="addr"><code class="addr-full">${ADBE.address}</code> <button class="copy-btn chip" type="button" data-copy="${ADBE.address}" aria-label="Copy contract address" hidden>Copy</button></p>`
    );
    expect(html).toContain('<p class="genuine">Robinhood&#39;s ADBE token, as listed in the <a href="/methodology#registry-and-look-alikes">pegproof registry</a></p>');
    expect(html).toContain(
      `<nav class="hero-actions" aria-label="ADBE links"><a class="btn" href="https://robinhoodchain.blockscout.com/address/${ADBE.address}">Explorer</a><a class="btn" href="/t/ADBE/series.csv">CSV</a></nav>`
    );
    expect(html).toContain(
      '<nav class="otp" aria-label="On this page"><p class="otp-h">On this page</p><a href="#control">Who controls each version</a><a href="#copycats">Copycats</a><a href="#monitored">Robinhood ADBE</a><a href="#activity">Activity</a><a href="#verify">Verify it yourself</a><a href="#cite">Cite</a></nav>'
    );
    expect(html).not.toContain('<nav class="toc"');
    for (const id of ['versions', 'control', 'copycats', 'monitored', 'activity', 'verify', 'cite']) expect(html).toContain(`id="${id}"`);
    expect(html.indexOf('<section id="control"')).toBeLessThan(html.indexOf('id="monitored"'));
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(new Set(ids).size);
    expect(html).not.toContain('id="look-alikes"');
    // the layout's copy script shows hidden copy buttons only where the clipboard exists
    expect(html).toContain("if (navigator.clipboard) document.querySelectorAll('.copy-btn[hidden]').forEach(function (b) { b.hidden = false; });");
  });

  it('checklist rows: a dot, a title and one muted line of facts the page knows', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).toContain('<section class="verdict st-adds" aria-label="Checklist"><p class="verdict-line">All checks pass</p><p class="verdict-sub">Read at block 64,000,000, 5 min ago</p><ul class="checklist">');
    const row = (cls: string, mark: string, t: string, s: string) =>
      `<li class="check st-${cls}"><span class="st st-${cls} st-20" aria-hidden="true">${mark}</span><span class="check-body"><span class="check-t">${t}</span><span class="check-s">${s}</span></span></li>`;
    expect(html).toContain(row('adds', '=', 'Event ledger agrees with a fresh chain read', 'No difference is open between the ledger and the chain read again for this token'));
    expect(html).toContain(row('adds', '=', 'No open flags', 'Nothing about this token is under review or failing to collect'));
    expect(html).not.toContain('No unexplained issuance');
    expect(html).toContain(row('adds', '=', 'Ledger complete', 'No gaps in the last 7 days, checked 5 min ago'));
    expect(html).toContain(
      row('adds', '=', 'Full history reconciles', 'Everything minted minus everything burned in the ledger equals the supply at block 64,000,000, checked 20 min ago')
    );
    expect(html).not.toContain('look-alike contracts use the NVDA ticker');
  });

  it('four tiles: shares with its 7-day change, value with the price per token, and the two windows as signed nets', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    await setSummaryColumns(env.DB, 1, { supply_7d_ago: '100000000000000000000000000' });
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).toContain(
      '<div class="tile" data-tile="shares"><p class="tile-label">Shares outstanding</p><p class="tile-fig">246,913,578</p><p class="tile-note"><span class="up">+23.5%</span> over 7 days. <a href="#verify">Exact figure</a></p></div>'
    );
    expect(html).toContain(
      '<div class="tile" data-tile="value"><p class="tile-label">Value estimate</p><p class="tile-fig">≈ $22.22B</p><p class="tile-note">$180.00 per token from Chainlink, as of 2026-10-05 13:15 UTC</p></div>'
    );
    expect(html).toContain('<div class="tile" data-tile="24h"><p class="tile-label">Net shares, 24 hours</p><p class="tile-fig"><span class="up">+6</span></p><p class="tile-note">Minted minus burned: 2 issuance transfers and 1 redemption transfer</p></div>');
    expect(html).toContain('<div class="tile" data-tile="7d"><p class="tile-label">Net shares, 7 days</p><p class="tile-fig"><span class="down">−2</span></p><p class="tile-note">Minted minus burned: 9 issuance transfers and 4 redemption transfers</p></div>');
  });

  it('a token without a price feed charts shares only, and says why there is no value chart', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    const card = section(await (await app.fetch(new Request('https://x/t/ADBE'), env)).text(), 'supply-chart');
    expect(card).toContain('<figure class="chart" data-chart="shares"');
    expect(card).not.toContain('data-chart="usd"');
    expect(card).not.toContain('sw-usd');
    expect(card).toContain('<p class="muted small">No Chainlink price feed for this token, so no value is charted.</p>');
    expect(card).not.toContain('Not enough history');
  });

  it('the chart card: a heading and the figures, no separate legend', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    const card = section(html, 'supply-chart');
    expect(card).toContain('<h2>Supply chart</h2>');
    expect(card).not.toContain('class="legend"');
    expect(card).not.toContain('class="sw ');
    expect(card).not.toContain('Hatched');
    expect(card).toContain('<figcaption>Value estimate (USD)</figcaption>');
    // Chainlink is named in the value tile's note, not again in the chart card
    expect(card).not.toContain('Chainlink');
    expect(card).not.toMatch(/≈ USD|\(estimate/);
    expect(card).toContain('<figure class="chart" data-chart="shares"');
    expect(card).toContain('<figure class="chart" data-chart="usd" data-unit="usd"');
  });

  it('a chart with a ledger gap says what the hatching means in its own note', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    await seedTokenSeries(env.DB, 1, { ...THREE_DAYS, gaps: [[63_100_000, 63_200_000]] });
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    const card = section(html, 'supply-chart');
    const shares = card.slice(card.indexOf('data-chart="shares"'), card.indexOf('data-chart="usd"'));
    expect(shares).toMatch(/<p class="muted chart-note">[^<]*Hatched: ledger gap\.<\/p>/);
    expect(card.slice(card.indexOf('data-chart="usd"'))).not.toContain('Hatched');
  });

  it('activity: no tiles repeating the headline figures, pills by event type, five rows shown and the rest in a disclosure', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    const kinds = ['mint', 'issue', 'burn', 'redeem', 'transfer', 'later_kind', 'issue', 'issue'];
    for (let i = 0; i < kinds.length; i++) {
      await seedEvent(env.DB, 1, { block: 64_000_001 + i, tx_hash: `0xev${i}`, log_index: 0, from_addr: TREASURY_ADDR, to_addr: HOLDER_ADDR, value: '1000000000000000000', kind: kinds[i] });
    }
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    const card = section(html, 'activity');
    expect(card).not.toContain('class="tile');
    // minted/burned and issued/redeemed are defined once, here, in the sense the page uses them
    expect(card).toContain('<p class="muted small">Minted: supply created. Burned: supply destroyed. Issued: tokens moved out of a treasury or the emission address. Redeemed: tokens moved into the redemption address.');
    // newest first: issue, issue, later_kind, redeem, burn | issue, mint; the transfer is not shown
    expect(card).toContain('<td class="mono ev-block">64,000,008</td><td class="ev-kind"><span class="pill pill-in">issued</span></td>');
    expect(card).not.toContain('64,000,005');
    expect(card).toContain('<span class="pill pill-other">other</span>');
    expect(card).not.toContain('unexplained');
    expect(card).toContain('<span class="pill pill-out">redeemed</span>');
    expect(card).toContain('<span class="pill pill-burn">burned</span>');
    expect(card).toContain(`<a class="addr-chip" href="https://robinhoodchain.blockscout.com/address/${TREASURY_ADDR}" title="${TREASURY_ADDR}"><code>0x1111…1111</code></a>`);
    const shown = card.slice(0, card.indexOf('<details'));
    expect((shown.match(/<tr><td class="mono ev-block">/g) ?? []).length).toBe(5);
    expect(card).toContain('<details class="ev-more"><summary>Show 2 more (latest 7 events)</summary>');
    expect((after(card, '<details').match(/<tr><td class="mono ev-block">/g) ?? []).length).toBe(2);
    expect(card).toContain('<span class="pill pill-mint">minted</span>');
    expect(html).not.toMatch(/class="[^"]*red/);
  });

  it('look-alikes: an amber callout naming the genuine address ends, one comparison card each, never "official"', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).toContain('<a href="#look-alikes">Look-alikes</a>');
    expect(html).not.toContain('Look-alikes (');
    for (const i of IMPOSTORS.filter((x) => x.mimics?.toLowerCase() === NVDA.address.toLowerCase())) {
      // the card heading shows the address in the same lowercase as the rest of the site
      expect(html).toContain(`<div class="lk-h"><code>${escapeHtml(`${i.address.toLowerCase().slice(0, 6)}…${i.address.toLowerCase().slice(-4)}`)}</code>`);
    }
    const card = section(html, 'look-alikes');
    expect(card).toContain('<div class="card-head"><h2>Look-alikes</h2></div>');
    expect(card).not.toContain('pill-warn');
    expect(card).toContain(
      `<strong>Other contracts on Robinhood Chain call themselves NVDA.</strong> They are not this token, whatever name or ticker they show. Before you buy or accept NVDA, compare the whole address with <code class="addr-cmp">${NVDA.address.toLowerCase()}</code>. A look-alike can be made to share its first and last characters, so checking only the ends is not enough.`
    );
    expect(card).not.toContain('starts with');
    const impostors = IMPOSTORS.filter((i) => i.mimics?.toLowerCase() === NVDA.address.toLowerCase());
    for (const i of impostors) {
      expect(card).toContain(`<a href="https://robinhoodchain.blockscout.com/address/${i.address}">View on explorer</a>`);
      expect(card).toContain(`<tr><th scope="row">On-chain name</th><td class="lk-bad">&quot;${escapeHtml(i.name)}&quot;</td><td class="lk-good">NVIDIA • Robinhood Token</td></tr>`);
      // Full addresses on both sides: a vanity look-alike sharing both ends must still read differently.
      expect(card).toContain(`<tr><th scope="row">Address</th><td class="lk-bad"><code class="addr-cmp">${i.address.toLowerCase()}</code></td><td class="lk-good"><code class="addr-cmp">${NVDA.address.toLowerCase()}</code></td></tr>`);
    }
    expect(card).toContain('<thead><tr><th></th><th scope="col">Look-alike</th><th scope="col">NVDA (this page)</th></tr></thead>');
    expect(card).not.toContain('<th scope="row">Status</th>');
    expect(card).not.toContain('This contract');
    expect(html).not.toMatch(/official/i);
    expect(html).not.toMatch(/suspect|suspicious|fraud/i);

    const summary = (await readTokenPageSummary(env.DB, NVDA.address))!;
    const entry = REGISTRY.find((e) => e.address.toLowerCase() === NVDA.address.toLowerCase())!;
    const many = Array.from({ length: 6 }, (_, i) => ({ ...impostors[0], address: `0x${String(i + 1).padStart(40, '0')}` }));
    const page = renderTokenPage(entry, summary, [], many, new Date(now), {});
    const big = section(page, 'look-alikes');
    expect(big.slice(0, big.indexOf('<details')).match(/<div class="lk">/g)!.length).toBe(4);
    expect(big).toContain('<details class="lk-more"><summary>Show 2 more look-alike contracts</summary>');
  });

  it('verify: two equations, three methods as CSS-only tabs, every call pinned to the snapshot block, and what to expect', async () => {
    const now = Date.now();
    await nvdaPriced(now);
    await seedEvent(env.DB, 1, { block: 64_000_002, tx_hash: '0xtx2', log_index: 0, from_addr: TREASURY_ADDR, to_addr: HOLDER_ADDR, value: '1000000000000000000', kind: 'issue' });
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    const v = section(html, 'verify');
    expect(v).toContain('<h2>Check these numbers against the chain</h2>');
    expect(v).not.toMatch(/about \d+ minutes?|in a few minutes|class="m-time"|class="mic"/);
    // shares = token supply × multiplier; value = token supply × price (the feed prices one token)
    expect(v).toContain('<div class="eq-row"><div class="term" data-term="supply" data-name="token supply, totalSupply()"><p class="t-l">Token supply</p><p class="t-f">123,456,789</p>');
    expect(v).toContain('<span class="op" aria-hidden="true">×</span><div class="term" data-term="mult" data-name="multiplier, uiMultiplier()"><p class="t-l">Multiplier</p><p class="t-f">2</p>');
    expect(v).not.toMatch(/split multiplier|share-split/i);
    expect(v).toContain('<span class="op" aria-hidden="true">=</span><div class="term result" data-term="shares" data-name="shares outstanding, totalSupply() and uiMultiplier()"><p class="t-l">Shares outstanding</p><p class="t-f">246,913,578</p>');
    expect(v).toContain('<div class="term" data-term="price" data-name="price per token, latestRoundData()"><p class="t-l">Price per token</p><p class="t-f">$180.00</p><p class="t-s">8 decimals</p>');
    expect(v).toContain('<p class="t-l">Value estimate</p><p class="t-f">≈ $22.22B</p>');
    // three methods, radios before the tabs and panels so `:checked ~` reaches them; the command line is the default
    for (const m of ['explorer', 'wallet', 'cli']) expect(v).toContain(`<input class="vm-radio sr" type="radio" name="verify-method" id="vm-${m}"${m === 'cli' ? ' checked' : ''}>`);
    expect(v.indexOf('id="vm-cli"')).toBeLessThan(v.indexOf('<div class="vm-tabs">'));
    expect(v).toContain('<label class="mth" for="vm-explorer"><span class="m-body"><span class="m-t">Block explorer</span><span class="m-s">No tools, just a browser</span></span></label>');
    expect(v).toContain('<span class="m-t">Block explorer</span>');
    expect(v).toContain('<span class="m-t">Wallet or RPC console</span>');
    expect(v).toContain('<span class="m-t">Command line</span>');
    expect(v).toContain('<div class="vm-panel vm-panel-explorer">');
    // cast and curl, pinned to block 64,000,000 (0x3d09000)
    expect(v).toContain(`cast call ${NVDA.address} \\\n  &quot;totalSupply()(uint256)&quot; \\\n  --rpc-url https://rpc.mainnet.chain.robinhood.com --block 64000000`);
    expect(v).toContain(escapeHtml(`{"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"${NVDA.address}","data":"0x18160ddd"},"0x3d09000"]}`));
    expect(v).toContain('<label for="vt-cast">cast (Foundry)</label><label for="vt-curl">curl</label>');
    expect(v).toContain('<div class="call" data-terms="supply shares value">');
    expect(v).toContain('<div class="call" data-terms="mult shares">');
    expect(v).toContain('<div class="call" data-terms="price value">');
    expect(v).toMatch(/<button class="copy-btn chip" type="button" data-copy="cast call [^"]+" aria-label="Copy command" hidden>Copy<\/button>/);
    // no balanceOf call: nothing under "What you should see" to compare it with
    expect(v).not.toContain('0x70a08231');
    // what you should see, at the snapshot block
    expect(v).toContain('<h3>What you should see</h3>');
    expect(v).toContain('<li><span class="r-l">totalSupply</span><span class="r-v mono">123456789000000000000000000</span><span class="r-m">= 123,456,789 tokens</span></li>');
    expect(v).not.toContain('type="checkbox"');
    expect(v).not.toContain('expect-done');
    expect(v).toContain('at &quot;latest&quot; the figures may have moved');
    expect(v).not.toContain('trust');
    expect(v).toContain('<p class="verify-lead">Two numbers come from the token contract and one from Chainlink:');
    expect(v).toContain('<b>latestRoundData()</b>: <span class="muted">the Chainlink price, 8 decimals, from the feed whose description() is &quot;');
    expect(v).not.toContain('verified');
    expect(v).toContain('One script reads the raw values at block 64,000,000 and prints MATCH or DIFFERS for each, or NOT CHECKED when the node gives no answer. Then it prints the shares and the value estimate they give.');
    expect(v).toContain('<span class="r-l">uiMultiplier</span><span class="r-v mono">2000000000000000000</span><span class="r-m">= × 2</span>');
    expect(v).toContain('<span class="r-l">latestRoundData answer</span><span class="r-v mono">18000000000</span><span class="r-m">= $180.00 per token (8 decimals)</span>');
    expect(v).toContain('<span class="r-l">oraclePaused</span><span class="r-v mono">false</span><span class="r-m">no corporate action in progress</span>');
    expect(v).toContain('Exact shares outstanding: 246,913,578 <span class="muted">(× 2; shares outstanding = totalSupply × uiMultiplier / 1e18)</span>');
    expect(v).toContain(`<pre><code>curl -fsSL https://x/t/NVDA/verify.sh | sh</code></pre>`);
    expect(v).toContain('Read the script first if you prefer: it only makes eth_calls.');
    // the enhancement script switches the call and counts nothing
    expect(html).not.toContain('You have verified');
  });

  it('verify without a price ends the strip at shares and says why; without a multiplier it says so on its card', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { ui_multiplier: null });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    const v = section(html, 'verify');
    expect(v).toContain('<p class="t-l">Multiplier</p><p class="t-f"><span class="muted">not observed</span></p><p class="t-s">pegproof has not observed one, so shares are token supply</p>');
    expect(v).not.toContain('Price per token');
    expect(v).toContain('<p class="eq-note">No value estimate: there is no Chainlink price feed for this token, so no USD estimate is shown.</p>');
    expect(v).toContain('Then it prints the shares they give.');
    expect(v).not.toContain('latestRoundData');
  });

  it('a zero-supply token: the exact line under "Verify it yourself" says no supply outstanding', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now, { total_supply: '0' });
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html.slice(html.indexOf('id="verify"'))).toContain('Exact shares outstanding: <span class="muted">no supply outstanding</span>');
    expect(html).not.toMatch(/<svg(?! class="(?:brand-mark|rose)")/);
    expect(html).not.toContain('−');
    expect(html).not.toContain('$0');
  });

  it('the cite card: the citation in a serif box and Copy citation for JavaScript; the CSV is in the header only', async () => {
    const now = Date.now();
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, now);
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    const c = section(html, 'cite');
    expect(c).toContain('<h2>Cite this page</h2>');
    expect(c).toMatch(/<p class="cite-box">pegproof, &quot;Adobe[^<]*CC-BY-4\.0<\/p>/);
    expect(c).toMatch(/<button class="btn copy-btn" type="button" data-copy="pegproof, &quot;Adobe[^"]*" aria-label="Copy citation" hidden>Copy citation<\/button>/);
    expect(c).not.toContain('series.csv');
    expect(html.match(/href="\/t\/ADBE\/series\.csv"/g)!.length).toBe(1);
  });
});

describe("GET /t/:param — Robinhood's detail folded under the stock block", () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  async function nvda(now: number) {
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now);
    await setSummaryColumns(env.DB, 1, { price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0 });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20) });
  }

  it('each section is a closed fold carrying the anchor it had, in order after the comparison', async () => {
    await nvda(Date.now());
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    const ids = ['monitored', 'supply-chart', 'activity', 'verify', 'cite'];
    for (const id of ids) {
      expect(html, id).toMatch(new RegExp(`<details class="fold" id="${id}"><summary`));
      expect(html, id).not.toMatch(new RegExp(`<details class="fold" id="${id}" open`));
      expect((html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length, id).toBe(1);
    }
    const at = (marker: string) => html.indexOf(marker);
    const order = ['<section id="control"', '<section id="copycats"', ...ids.map((id) => `<details class="fold" id="${id}">`)].map(at);
    expect(order.every((x) => x > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('nothing is lost: every heading, the verify script and the CSV are still on the page', async () => {
    await nvda(Date.now());
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    for (const h of ['<h2>Supply chart</h2>', '<h2>Activity</h2>', 'Check these numbers against the chain', 'Cite this page', 'Robinhood NVDA, monitored by pegproof']) expect(html, h).toContain(h);
    expect(html).toContain('/t/NVDA/verify.sh');
    expect(html).toContain('/t/NVDA/series.csv');
    expect(html).toContain('<summary class="fold-h">Charts: shares and value</summary>');
    expect(html).toContain('<summary class="fold-h">Robinhood NVDA: supply and full history</summary>');
  });

  it('a chart opened from a closed fold is redrawn at its width', async () => {
    await nvda(Date.now());
    const html = await (await app.fetch(new Request('https://x/t/NVDA'), env)).text();
    expect(html).toContain("addEventListener('toggle'");
  });

  it('the contents list: the comparison, the copycats, then the Robinhood detail', async () => {
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, Date.now());
    const html = await (await app.fetch(new Request('https://x/t/ADBE'), env)).text();
    expect(html).toContain(
      '<nav class="otp" aria-label="On this page"><p class="otp-h">On this page</p><a href="#control">Who controls each version</a><a href="#copycats">Copycats</a><a href="#monitored">Robinhood ADBE</a><a href="#activity">Activity</a><a href="#verify">Verify it yourself</a><a href="#cite">Cite</a></nav>'
    );
  });

  it("Coinbase's fold sits after the Robinhood detail and before the citation", async () => {
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, Date.now());
    const summary = (await readTokenPageSummary(env.DB, ADBE.address))!;
    const entry = REGISTRY.find((e) => e.address.toLowerCase() === ADBE.address.toLowerCase())!;
    const cb = '<details class="fold" id="coinbase-detail"><summary class="fold-h">Coinbase ADBEc</summary></details>';
    const html = renderTokenPage(entry, summary, [], [], new Date(), { stockTop: '<section class="stock-top"></section>', coinbaseDetail: cb });
    expect(html.indexOf('id="activity"')).toBeLessThan(html.indexOf('id="coinbase-detail"'));
    expect(html.indexOf('id="verify"')).toBeLessThan(html.indexOf('id="coinbase-detail"'));
    expect(html.indexOf('id="coinbase-detail"')).toBeLessThan(html.indexOf('id="cite"'));
  });

  it('a token page without a stock block folds nothing', async () => {
    await seedTokenRow(env.DB, 1, ADBE);
    await seedTokenSummary(env.DB, 1, ADBE, Date.now());
    const summary = (await readTokenPageSummary(env.DB, ADBE.address))!;
    const entry = REGISTRY.find((e) => e.address.toLowerCase() === ADBE.address.toLowerCase())!;
    expect(renderTokenPage(entry, summary, [], [], new Date())).not.toContain('class="fold"');
  });
});

describe('GET /t/:param for an unknown token', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('a 404 page that says what was not found and where to go next, without JavaScript', async () => {
    const res = await app.fetch(new Request('https://x/t/ZZZZNOTATICKER'), env);
    expect(res.status).toBe(404);
    const html = await res.text();
    const main = html.slice(html.indexOf('<main id="main">'), html.indexOf('</main>'));
    expect(main).toContain('<h1>Token not found</h1>');
    expect(main).toContain('<p>No tracked token has the ticker or address &quot;ZZZZNOTATICKER&quot;.</p>');
    expect(main).toContain(`<p>Search by ticker or contract address above, or see <a href="/robinhood/tokens">all ${REGISTRY.length} of Robinhood&#39;s tokens</a>.</p>`);
    expect(main).not.toContain('<script');
  });

  it('a non-canonical param (a search with a space or a stray newline) is a 404 that still suggests tickers', async () => {
    for (const path of ['/t/NV%20DA', '/t/NVDA%0A']) {
      const res = await app.fetch(new Request(`https://x${path}`), env);
      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toMatch(/<p>Did you mean: <a href="\/t\/NVDA">NVDA<\/a>/);
    }
  });

  it('a whole address that is neither a registry token nor catalogued gets the address check\'s answer', async () => {
    const addr = '0x1111111111111111111111111111111111111111';
    const search = await app.fetch(new Request(`https://x/search?q=${addr}`), env);
    expect(search.status).toBe(302);
    expect(search.headers.get('Location')).toBe(`/t/${addr}`);
    const res = await app.fetch(new Request(`https://x/t/${addr.toUpperCase().replace('0X', '0x')}`), env);
    expect(res.status).toBe(404);
    const html = await res.text();
    const main = html.slice(html.indexOf('<main id="main">'), html.indexOf('</main>'));
    expect(main).toContain('<h1>Not in the registry</h1>');
    expect(main).toContain(`<p><code class="addr-cmp">${addr}</code> is not one of Robinhood&#39;s ${REGISTRY.length} Stock Tokens in the pegproof registry, and it is not in pegproof&#39;s list of known look-alikes. That says nothing else about the contract.</p>`);
    expect(main).toContain('<a href="/#check">home page</a>');
    expect(main).not.toMatch(/suspect|suspicious|official|fraud|scam|fake/i);
    // The verdict follows resolution: a registry address spelled 0X… is not canonical, so it is
    // "Token not found", never "Not in the registry".
    const upper = await (await app.fetch(new Request(`https://x/t/0X${NVDA.address.slice(2)}`), env)).text();
    expect(upper).toContain('<h1>Token not found</h1>');
    expect(upper).not.toContain('Not in the registry');
    // A ticker-shaped param that happens to start with 0x is not an address either.
    expect(await (await app.fetch(new Request('https://x/t/0x12'), env)).text()).not.toContain('Not in the registry');
    // A catalogued address still gets its own page, and a ticker still gets "Token not found".
    expect((await app.fetch(new Request(`https://x/t/${IMPOSTORS[0]!.address}`), env)).status).toBe(200);
    expect(await (await app.fetch(new Request('https://x/t/ZZZZNOTATICKER'), env)).text()).toContain('<h1>Token not found</h1>');
  });

  it('/docs carries the anchor the address check links to', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('<h2 id="address-lookup">Address lookup (free)</h2>');
  });

  it('a near miss still gets its suggestions first', async () => {
    const html = await (await app.fetch(new Request('https://x/t/NVDQ'), env)).text();
    const main = html.slice(html.indexOf('<main id="main">'), html.indexOf('</main>'));
    expect(main).toMatch(/<p>Did you mean: <a href="\/t\/NVDA">NVDA<\/a>/);
    expect(main.indexOf('Did you mean')).toBeLessThan(main.indexOf('Search by ticker'));
  });
});

describe('footer on pages with nothing to date', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('/docs, /methodology, /reports and an unknown token carry no "as of"', async () => {
    for (const path of ['/docs', '/methodology', '/reports', '/t/ZZZZNOTATICKER']) {
      const html = await (await app.fetch(new Request(`https://x${path}`), env)).text();
      expect(html, path).toContain('</nav></footer>');
      expect(html, path).not.toContain('as of —');
    }
  });
});

/** The text a reader sees: scripts, styles and tags removed (so attribute values such as a copy
 * button's data-copy are not counted), entities for the characters checked here decoded. */
function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&middot;|&#183;|&#xb7;/gi, '·');
}

/** Visible text minus what readers copy or compare character for character: every command block
 * (`<pre>`), the raw eth_call values under "What you should see", and a raw API value quoted as
 * code on /docs (`<code>1000000000000000000</code>`). */
function proseText(html: string): string {
  return visibleText(
    html
      .replace(/<pre[\s\S]*?<\/pre>/g, ' ')
      .replace(/<span class="r-v mono">[^<]*<\/span>/g, ' ')
      .replace(/<code>\d+<\/code>/g, ' ')
  );
}

describe('copy formatting on every served page', () => {
  const REPORT = {
    week: '2026-w41', close_time: '2026-10-10T00:00:00.000Z', read_at_block: 81_500_000, read_at_time: '2026-10-10T01:05:00.000Z',
    frozen_at: '2026-10-10T01:10:00.000Z', ledger_complete: true, sentence: 'In the market week ending Friday 9 October 2026, the biggest rise in supply was ADBE +9.0%.',
    aggregates: { total_usd: 5_000_000, priced_tokens: 1, measured_7d: 1, grew_7d: 1, shrank_7d: 0, flat_7d: 0, top_growing: [{ ticker: 'ADBE', change_7d_pct: 9 }], top_shrinking: [] },
    tokens: [],
  };

  async function pages(): Promise<Record<string, string>> {
    const now = Date.now();
    await seedSnapshot(
      env.DB,
      [tokenEntry({ token_id: 1, ...ADBE, history: { status: 'match', diff: '0', checked_at: freshIso(now, 20) } } as never, now), tokenEntry({ token_id: 2, ...JNJ, total_supply: '0' }, now)],
      { referenceMs: now, asOfBlock: 83_304_847 }
    );
    await seedTokenRow(env.DB, 1, NVDA);
    await seedTokenSummary(env.DB, 1, NVDA, now, { state_as_of_block: 83_304_847 });
    await setSummaryColumns(env.DB, 1, { price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0 });
    await seedHistoryProof(env.DB, 1, { status: 'match', diff: '0', checkedAt: freshIso(now, 20), snapBlock: 83_304_000 });
    await seedTokenSeries(env.DB, 1, THREE_DAYS);
    await seedTokenRow(env.DB, 2, ADBE);
    await seedTokenSummary(env.DB, 2, ADBE, now, { state_as_of_block: 83_304_847 });
    await seedTokenRow(env.DB, 3, JNJ);
    await seedTokenSummary(env.DB, 3, JNJ, now, { state_as_of_block: 83_304_847, total_supply: '0' });
    await env.DB.prepare("INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES ('2026-w41', ?, 81500000, 1, '2026-10-10T01:10:00.000Z', NULL)")
      .bind(JSON.stringify(REPORT))
      .run();
    const out: Record<string, string> = {};
    for (const path of ['/', '/robinhood', '/t/NVDA', '/t/ADBE', '/t/JNJ', '/docs', '/methodology', '/reports', '/reports/2026-w41', '/status', '/t/ZZZZNOTATICKER']) {
      // Eleven pages per call, five calls: past the per-IP limiter's 100 a minute, which is not what these tests check.
      out[path] = await (await fetchFresh(`https://x${path}`, { ...env, PUBLIC_LIMITER: undefined } as typeof env)).text();
    }
    return out;
  }

  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('no "·" separator in the visible text of any page', async () => {
    for (const [path, html] of Object.entries(await pages())) {
      const text = visibleText(html);
      const at = text.indexOf('·');
      expect(at, `${path}: …${text.slice(Math.max(0, at - 60), at + 40)}…`).toBe(-1);
    }
  });

  it('every block number and count a reader reads carries thousands separators', async () => {
    for (const [path, html] of Object.entries(await pages())) {
      const m = proseText(html).match(/.{0,50}\b\d{6,}\b.{0,20}/);
      expect(m?.[0] ?? null, path).toBeNull();
    }
  });

  it('timestamps read as "YYYY-MM-DD HH:MM UTC", never ISO with T and Z', async () => {
    const all = await pages();
    for (const [path, html] of Object.entries(all)) {
      expect(proseText(html), path).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      expect(proseText(html), path).not.toMatch(/\d{2}:\d{2}:\d{2}/);
    }
    const nvda = all['/t/NVDA'];
    expect(nvda).toMatch(/<p class="cite-box">pegproof, &quot;[^<]*\(NVDA\) supply&quot;, read at block 83,304,847 \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\), https:\/\/x\/t\/NVDA, CC-BY-4\.0<\/p>/);
    expect(nvda).toMatch(/Figures read at block 83,304,847 \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)\./);
    expect(nvda).toMatch(/<footer>.*as of block 83,304,847 at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC<\/footer>/);
    expect(all['/robinhood']).toMatch(/Read at block 83,304,847, (just now|\d+ min ago)/);
    const report = all['/reports/2026-w41'];
    expect(report).toContain('frozen 2026-10-10 01:10 UTC, https://x/reports/2026-w41, CC-BY-4.0');
    expect(report).toContain('Figures read at block 81,500,000 (2026-10-10 01:05 UTC).');
    expect(all['/reports']).toContain('<td>2026-10-10 01:10 UTC</td>');
  });

  it('the zero-supply page keeps its forbidden words and glyphs out', async () => {
    const html = (await pages())['/t/JNJ'];
    expect(html).toContain('no supply outstanding');
    expect(html).not.toMatch(/suspect|suspicious|official|fraud|class="[^"]*red/i);
    expect(html).not.toContain('−');
    expect(html).not.toContain('$0');
    expect(html).not.toMatch(/<svg(?! class="(?:brand-mark|rose)")/);
  });

  it('token names drop the " • Robinhood Token" suffix everywhere except the look-alike comparison of on-chain names', async () => {
    const all = await pages();
    for (const [path, html] of Object.entries(all)) {
      const text = proseText(html.replace(/<table class="cmp">[\s\S]*?<\/table>/g, ''));
      expect(text, path).not.toContain('•');
    }
    expect(all['/t/NVDA']).toContain('<h2 id="monitored-h">Robinhood NVDA, monitored by pegproof</h2>');
    expect(all['/t/NVDA']).toContain('<tr><th scope="row">On-chain name</th>');
    expect(all['/t/NVDA']).toContain('<td class="lk-good">NVIDIA • Robinhood Token</td>');
  });
});
