import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import {
  checkRobinhoodList,
  MULTIPLIER_REL_TOLERANCE,
  LIST_FAILURE_ALERT_DAYS,
  type RobinhoodListCheckResult,
} from '../src/robinhood-list.js';
import type { RegistryRef } from '../../registry/src/robinhood-assets.js';

const DAY1 = '2026-10-13T00:05:00.000Z';
const DAY1_LATER = '2026-10-13T00:15:00.000Z';
const day = (n: number) => new Date(Date.parse(DAY1) + (n - 1) * 86_400_000).toISOString();

const A = '0x' + 'a1'.repeat(20);
const B = '0x' + 'b2'.repeat(20);
const C = '0x' + 'c3'.repeat(20);
const NEW = '0x' + 'd4'.repeat(20);

const REG: RegistryRef[] = [
  { address: A, ticker: 'AAA' },
  { address: B, ticker: 'BBB' },
  { address: C, ticker: 'CCC' },
];

interface Entry { address: string; symbol: string; status?: string; current?: string; pending?: string; name?: string }
function listJson(entries: Entry[]) {
  return {
    assets: entries.map((e) => ({
      id: '0x01',
      tokenSymbol: e.symbol,
      tokenName: e.name ?? `${e.symbol} • Robinhood Token`,
      tokenDecimals: 18,
      isin: 'US0000000000',
      status: e.status ?? 'ASSET_STATUS_ACTIVE',
      currentMultiplier: e.current ?? '1.000000000000000000',
      pendingMultiplier: e.pending ?? '',
      deployments: [{ contractAddress: e.address.toUpperCase().replace('0X', '0x'), chainId: 4663, networkName: 'Robinhood Chain' }],
    })),
  };
}
const SAME: Entry[] = [
  { address: A, symbol: 'AAA' },
  { address: B, symbol: 'BBB' },
  { address: C, symbol: 'CCC' },
];

function jsonFetch(body: unknown, status = 200) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  );
}
const failingFetch = () => vi.fn(async () => { throw new Error('connect ECONNREFUSED'); });

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) await env.DB.exec(stmt);
  for (const t of ['alerts_outbox', 'public_token_summary', 'robinhood_list_check', 'robinhood_token_multipliers', 'tokens']) await env.DB.exec(`DELETE FROM ${t}`);
}

async function alerts(): Promise<{ severity: string; message: string }[]> {
  return ((await env.DB.prepare('SELECT severity, message FROM alerts_outbox ORDER BY id').all()).results ?? []) as any[];
}

async function seedMultiplier(id: number, address: string, ticker: string, uiMultiplier: string | null) {
  await env.DB.prepare(
    "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')"
  ).bind(id, address, ticker).run();
  await env.DB.prepare(
    'INSERT INTO public_token_summary (token_id, ticker, address, ui_multiplier, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, ticker, address, uiMultiplier, DAY1).run();
}

const run = (nowIso: string, fetchFn: typeof fetch, registry: readonly RegistryRef[] = REG): Promise<RobinhoodListCheckResult> =>
  checkRobinhoodList(env.DB, nowIso, { fetchFn, registry, log: () => {} });

describe('checkRobinhoodList', () => {
  beforeEach(resetDb);

  it('fetches the official list once, with accept: application/json and a pegproof User-Agent', async () => {
    const f = jsonFetch(listJson(SAME));
    const r = await run(DAY1, f as unknown as typeof fetch);
    expect(r).toMatchObject({ outcome: 'ok', findings: 0, alertsQueued: 0 });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe('https://api.robinhood.com/rhj/assets');
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('user-agent')).toMatch(/pegproof/);
    expect(init?.signal).toBeDefined();
    expect(await alerts()).toEqual([]);
  });

  it('runs once per UTC day: a later tick the same day does not fetch, the next day does', async () => {
    const f = jsonFetch(listJson(SAME));
    await run(DAY1, f as unknown as typeof fetch);
    const later = await run(DAY1_LATER, f as unknown as typeof fetch);
    expect(later.outcome).toBe('skipped');
    expect(f).toHaveBeenCalledTimes(1);
    await run(day(2), f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('a skipped tick costs one D1 statement', async () => {
    await run(DAY1, jsonFetch(listJson(SAME)) as unknown as typeof fetch);
    let prepared = 0;
    const counting = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') return (sql: string) => { prepared++; return target.prepare(sql); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const r = await checkRobinhoodList(counting, DAY1_LATER, { fetchFn: failingFetch() as unknown as typeof fetch, registry: REG, log: () => {} });
    expect(r.outcome).toBe('skipped');
    expect(prepared).toBe(1);
  });

  it('alerts a new official address, naming the sync command', async () => {
    await run(DAY1, jsonFetch(listJson([...SAME, { address: NEW, symbol: 'NEWT' }])) as unknown as typeof fetch);
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toBe(`new official Robinhood token: NEWT ${NEW} — run \`npm run registry:sync\``);
  });

  it('alerts a registry token missing from the list, and one the list marks inactive', async () => {
    await run(DAY1, jsonFetch(listJson([{ address: A, symbol: 'AAA' }, { address: B, symbol: 'BBB', status: 'ASSET_STATUS_HALTED' }])) as unknown as typeof fetch);
    const messages = (await alerts()).map((r) => r.message);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatch(new RegExp(`^Robinhood lists registry token BBB ${B} as ASSET_STATUS_HALTED`));
    expect(messages[1]).toMatch(new RegExp(`^registry token CCC ${C} is not in Robinhood's official token list`));
  });

  it('alerts a symbol mismatch', async () => {
    await run(DAY1, jsonFetch(listJson([{ address: A, symbol: 'AAAX' }, { address: B, symbol: 'BBB' }, { address: C, symbol: 'CCC' }])) as unknown as typeof fetch);
    const messages = (await alerts()).map((r) => r.message);
    expect(messages).toEqual([expect.stringMatching(new RegExp(`^symbol mismatch for ${A}: registry ticker AAA, Robinhood list symbol AAAX`))]);
  });

  it('alerts an invalid list entry (string rules) with its text escaped, never onboarding it', async () => {
    await run(DAY1, jsonFetch(listJson([...SAME, { address: NEW, symbol: 'X\nY' }])) as unknown as typeof fetch);
    const messages = (await alerts()).map((r) => r.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(new RegExp(`^Robinhood list entry ${NEW} fails the registry's string rules`));
    expect(messages[0]).not.toContain('\n');
  });

  describe('multiplier', () => {
    it(`alerts when the list multiplier differs from our latest stored one by more than ${MULTIPLIER_REL_TOLERANCE}, with the pending value as information`, async () => {
      await seedMultiplier(1, A, 'AAA', '1000000000000000000');
      await seedMultiplier(2, B, 'BBB', '1000500000000000000');
      await run(DAY1, jsonFetch(listJson([
        { address: A, symbol: 'AAA', current: '1.000100000000000000', pending: '1.000200000000000000' },
        { address: B, symbol: 'BBB', current: '1.000500000000000000' },
        { address: C, symbol: 'CCC', current: '3.0' },
      ])) as unknown as typeof fetch);
      const messages = (await alerts()).map((r) => r.message);
      // C has no stored multiplier, so it is not compared; B matches exactly.
      expect(messages).toEqual([
        `ui multiplier differs for AAA ${A}: Robinhood list 1.000100000000000000, our latest snapshot 1.000000000000000000 ` +
          `(relative difference 1.0e-4, tolerance 1e-6); Robinhood also lists a pending multiplier 1.000200000000000000`,
      ]);
    });

    it('a list multiplier with more than 18 fractional digits skips that token; the check still completes and other tokens are compared', async () => {
      await seedMultiplier(1, A, 'AAA', '1000000000000000000');
      await seedMultiplier(2, B, 'BBB', '1000000000000000000');
      const lines: string[] = [];
      const r = await checkRobinhoodList(env.DB, DAY1, {
        fetchFn: jsonFetch(listJson([
          { address: A, symbol: 'AAA', current: '1.0000000000000000001' },
          { address: B, symbol: 'BBB', current: '1.5' },
          { address: C, symbol: 'CCC' },
        ])) as unknown as typeof fetch,
        registry: REG,
        log: (l) => lines.push(l),
      });
      expect(r.outcome).toBe('ok');
      expect((await alerts()).map((a) => a.message)).toEqual([expect.stringContaining(`ui multiplier differs for BBB ${B}`)]);
      const state = await env.DB.prepare('SELECT last_check_day, consecutive_failures FROM robinhood_list_check WHERE id = 1').first();
      expect(state).toEqual({ last_check_day: '2026-10-13', consecutive_failures: 0 });
      expect(lines.some((l) => l.includes(A))).toBe(true);
    });

    it('stays quiet within the tolerance, and ignores a NULL stored multiplier', async () => {
      await seedMultiplier(1, A, 'AAA', '1000000000000000000');
      await seedMultiplier(2, B, 'BBB', null);
      await run(DAY1, jsonFetch(listJson([
        { address: A, symbol: 'AAA', current: '1.000000500000000000' },
        { address: B, symbol: 'BBB', current: '9' },
        { address: C, symbol: 'CCC' },
      ])) as unknown as typeof fetch);
      expect(await alerts()).toEqual([]);
    });
  });

  describe('stored multipliers (the token page compares them with the on-chain one)', () => {
    async function stored() {
      return ((await env.DB
        .prepare('SELECT address, current_multiplier, pending_multiplier, checked_day FROM robinhood_token_multipliers ORDER BY address')
        .all()).results ?? []) as any[];
    }

    it('stores the current and pending multiplier of every registry token, scaled by 1e18, with the check day', async () => {
      await run(DAY1, jsonFetch(listJson([
        { address: A, symbol: 'AAA', current: '1.0011', pending: '1.002' },
        { address: B, symbol: 'BBB', current: '4' },
        { address: C, symbol: 'CCC' },
        { address: NEW, symbol: 'NEWT', current: '2' }, // not in the registry: not stored
      ])) as unknown as typeof fetch);
      expect(await stored()).toEqual([
        { address: A, current_multiplier: '1001100000000000000', pending_multiplier: '1002000000000000000', checked_day: '2026-10-13' },
        { address: B, current_multiplier: '4000000000000000000', pending_multiplier: null, checked_day: '2026-10-13' },
        { address: C, current_multiplier: '1000000000000000000', pending_multiplier: null, checked_day: '2026-10-13' },
      ]);
    });

    it('the next successful day replaces the values and drops a token the list no longer has; a failed day keeps them', async () => {
      await run(day(1), jsonFetch(listJson(SAME)) as unknown as typeof fetch);
      await run(day(2), failingFetch() as unknown as typeof fetch);
      expect((await stored()).map((r) => r.checked_day)).toEqual(['2026-10-13', '2026-10-13', '2026-10-13']);
      await run(day(3), jsonFetch(listJson([{ address: A, symbol: 'AAA', current: '1.5' }, { address: B, symbol: 'BBB' }])) as unknown as typeof fetch);
      expect(await stored()).toEqual([
        { address: A, current_multiplier: '1500000000000000000', pending_multiplier: null, checked_day: '2026-10-15' },
        { address: B, current_multiplier: '1000000000000000000', pending_multiplier: null, checked_day: '2026-10-15' },
      ]);
    });

    it('costs two statements however many tokens the list has', async () => {
      let prepared = 0;
      const counting = new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === 'prepare') return (sql: string) => { prepared++; return target.prepare(sql); };
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const many: RegistryRef[] = Array.from({ length: 200 }, (_, i) => ({ address: '0x' + (i + 1).toString(16).padStart(40, '0'), ticker: `T${i}` }));
      const list = listJson(many.map((r) => ({ address: r.address, symbol: r.ticker })));
      await checkRobinhoodList(counting, DAY1, { fetchFn: jsonFetch(list) as unknown as typeof fetch, registry: many, log: () => {} });
      expect(await stored()).toHaveLength(200);
      // state read, summary read, state write, then the store: one upsert and one delete.
      expect(prepared).toBe(5);
    });

    it('without the table the check still succeeds, alerts as before, and logs the failed store', async () => {
      await env.DB.exec('DROP TABLE robinhood_token_multipliers');
      const lines: string[] = [];
      const withNew = listJson([...SAME, { address: NEW, symbol: 'NEWT' }]);
      const r = await checkRobinhoodList(env.DB, DAY1, { fetchFn: jsonFetch(withNew) as unknown as typeof fetch, registry: REG, log: (l) => lines.push(l) });
      expect(r).toMatchObject({ outcome: 'ok', findings: 1, alertsQueued: 1 });
      expect(await alerts()).toHaveLength(1);
      expect(lines.some((l) => /multiplier.*no such table/.test(l))).toBe(true);
      const state = (await env.DB.prepare('SELECT last_check_day FROM robinhood_list_check WHERE id = 1').first()) as { last_check_day: string } | null;
      expect(state?.last_check_day).toBe('2026-10-13');
      await env.DB.exec('CREATE TABLE robinhood_token_multipliers (address TEXT PRIMARY KEY, current_multiplier TEXT NOT NULL, pending_multiplier TEXT, checked_day TEXT NOT NULL)');
    });
  });

  it('a new official token missing from the registry is reminded every day until it is onboarded', async () => {
    // 2026-10-16: ZETA was alerted once and then waited ten days for the sync.
    const withNew = listJson([...SAME, { address: NEW, symbol: 'NEWT' }]);
    await run(day(1), jsonFetch(withNew) as unknown as typeof fetch);
    await run(day(2), jsonFetch(withNew) as unknown as typeof fetch);
    await run(day(3), jsonFetch(withNew) as unknown as typeof fetch);
    const messages = (await alerts()).map((a: any) => a.message as string);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatch(/^new official Robinhood token: NEWT/);
    expect(messages[1]).toMatch(/^still not in the registry: new official Robinhood token: NEWT .*registry:sync/);
    await run(day(4), jsonFetch(listJson(SAME)) as unknown as typeof fetch);
    expect(await alerts()).toHaveLength(3);
  });

  it('any other persistent finding is alerted once, and again after it went away and came back', async () => {
    const withoutOne = listJson(SAME.slice(1));
    await run(day(1), jsonFetch(withoutOne) as unknown as typeof fetch);
    await run(day(2), jsonFetch(withoutOne) as unknown as typeof fetch);
    await run(day(3), jsonFetch(withoutOne) as unknown as typeof fetch);
    expect(await alerts()).toHaveLength(1);
    await run(day(4), jsonFetch(listJson(SAME)) as unknown as typeof fetch);
    expect(await alerts()).toHaveLength(1);
    await run(day(5), jsonFetch(withoutOne) as unknown as typeof fetch);
    expect(await alerts()).toHaveLength(2);
  });

  it('a failed day keeps the open findings: no repeat alert for them when the list comes back unchanged', async () => {
    const withoutOne = listJson(SAME.slice(1));
    await run(day(1), jsonFetch(withoutOne) as unknown as typeof fetch);
    await run(day(2), failingFetch() as unknown as typeof fetch);
    await run(day(3), jsonFetch(withoutOne) as unknown as typeof fetch);
    expect(await alerts()).toHaveLength(1);
  });

  it(`fetch failures: silent until ${LIST_FAILURE_ALERT_DAYS} consecutive failed days, then one alert; reset on success`, async () => {
    const f = failingFetch() as unknown as typeof fetch;
    expect((await run(day(1), f)).outcome).toBe('failed');
    await run(day(2), f);
    expect(await alerts()).toEqual([]);
    await run(day(3), f);
    const after3 = await alerts();
    expect(after3).toHaveLength(1);
    expect(after3[0].message).toMatch(/^Robinhood official token list check failed 3 days in a row/);
    expect(after3[0].message).toMatch(/ECONNREFUSED/);
    await run(day(4), f);
    expect(await alerts()).toHaveLength(1);
    await run(day(5), jsonFetch(listJson(SAME)) as unknown as typeof fetch);
    await run(day(6), f);
    await run(day(7), f);
    expect(await alerts()).toHaveLength(1);
    await run(day(8), f);
    expect(await alerts()).toHaveLength(2);
  });

  it.each([
    ['HTTP 403 (Cloudflare refusing the egress)', () => jsonFetch({ error: 'forbidden' }, 403)],
    ['a shape change', () => jsonFetch({ results: [] })],
    ['an empty list', () => jsonFetch({ assets: [] })],
    ['a non-JSON body', () => vi.fn(async () => new Response('<html>challenge</html>', { status: 200 }))],
  ])('%s counts as a failed day, not as findings', async (_label, make) => {
    const r = await run(DAY1, make() as unknown as typeof fetch);
    expect(r.outcome).toBe('failed');
    expect(await alerts()).toEqual([]);
  });

  it('gives up on a fetch that hangs past the timeout', async () => {
    const hanging = vi.fn((_u: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })
    );
    const r = await checkRobinhoodList(env.DB, DAY1, { fetchFn: hanging as unknown as typeof fetch, registry: REG, log: () => {}, timeoutMs: 20 });
    expect(r.outcome).toBe('failed');
  });

  it('never throws, even when D1 itself fails', async () => {
    const broken = { prepare: () => { throw new Error('D1 down'); } } as unknown as D1Database;
    const r = await checkRobinhoodList(broken, DAY1, { fetchFn: jsonFetch(listJson(SAME)) as unknown as typeof fetch, registry: REG, log: () => {} });
    expect(r.outcome).toBe('error');
  });

  it('collapses a flood of findings into a capped number of alerts plus one summary', async () => {
    const many: RegistryRef[] = Array.from({ length: 30 }, (_, i) => ({ address: '0x' + i.toString(16).padStart(40, '0'), ticker: `T${i}` }));
    await run(DAY1, jsonFetch(listJson(SAME)) as unknown as typeof fetch, [...REG, ...many]);
    const messages = (await alerts()).map((r) => r.message);
    expect(messages.length).toBeLessThanOrEqual(11);
    expect(messages[messages.length - 1]).toMatch(/^Robinhood official token list: 20 more finding\(s\) not alerted individually/);
  });
});
