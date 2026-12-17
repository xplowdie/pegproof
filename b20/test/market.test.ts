import { describe, it, expect } from 'vitest';
import {
  buildMarket, carriedPrices, isStale, marketAsOf, parseLlamaPrices, priceUrls, PRICES_URL, URL_MAX, MARKET_VERSION, STALE_AFTER_MS,
  type MarketInputToken, type TokenPrice,
} from '../src/core/market.js';

const NOW = '2026-12-03T09:00:00.000Z';
const WAD = '1000000000000000000';

const addr = (symbol: string) => `0xb2${symbol.toLowerCase().padEnd(38, '0').slice(0, 38)}`;
const tok = (symbol: string, over: Partial<MarketInputToken> = {}): MarketInputToken => ({
  address: addr(symbol),
  symbol,
  name: `${symbol} name`,
  decimals: 8,
  supply: '100000000000',
  multiplier: WAD,
  supply_7d_ago: null,
  supply_30d_ago: null,
  ...over,
});
const price = (symbol: string, price_usd: number, price_at = '2026-12-03T08:55:53.000Z'): TokenPrice => ({ address: addr(symbol), price_usd, price_at });
const READ = '2026-12-03T09:00:00.000Z';

describe('priceUrls', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `0xb2${i.toString(16).padStart(38, '0')}`);

  it('one URL for a few addresses: base:<address>, comma-separated, in order', () => {
    expect(priceUrls(['0xB2AA', '0xb2bb'])).toEqual([`${PRICES_URL}base:0xb2aa,base:0xb2bb`]);
    expect(PRICES_URL).toBe('https://coins.llama.fi/prices/current/');
  });

  it("splits so that no URL is longer than DefiLlama's free limit, every address once", () => {
    const list = many(400);
    const urls = priceUrls(list);
    expect(URL_MAX).toBe(9000);
    expect(urls.length).toBe(3);
    expect(urls.every((u) => u.length <= URL_MAX)).toBe(true);
    expect(urls.flatMap((u) => u.slice(PRICES_URL.length).split(','))).toEqual(list.map((a) => `base:${a}`));
    expect(priceUrls(many(236)).length).toBe(2);
  });

  it('no address, no URL', () => {
    expect(priceUrls([])).toEqual([]);
  });
});

describe('parseLlamaPrices', () => {
  const A = '0xb20000000000000000000078ee7ce2fe4908108c';
  const READ_MS = Date.parse('2026-12-04T08:00:00.000Z');

  it('keeps the lower-case address, the price and the price time (unix seconds as ISO)', () => {
    const body = { coins: { [`base:${A.toUpperCase().replace('0X', '0x')}`]: { decimals: 8, symbol: 'NVDAc', price: 143.2328159757318, timestamp: 1796363814, confidence: 0.99 } } };
    expect(parseLlamaPrices(body, READ_MS)).toEqual([{ address: A, price_usd: 143.2328159757318, price_at: new Date(1796363814 * 1000).toISOString() }]);
  });

  it('drops an entry without a finite price above zero or without a usable time', () => {
    const k = (i: number) => `base:0xb2${String(i).padStart(38, '0')}`;
    const body = {
      coins: {
        [k(1)]: { price: null, timestamp: 1796363814 },
        [k(2)]: { price: 0, timestamp: 1796363814 },
        [k(3)]: { price: '143.2', timestamp: 1796363814 },
        [k(4)]: { price: Number.NaN, timestamp: 1796363814 },
        [k(5)]: { price: 1 },
        [k(6)]: { price: 1, timestamp: '1796363814' },
        [k(7)]: { price: 1, timestamp: 1e20 },
        [k(8)]: null,
        [k(9)]: { price: 2, timestamp: 1796363814 },
      },
    };
    expect(parseLlamaPrices(body, READ_MS)!.map((p) => p.address)).toEqual([k(9).slice(5)]);
  });

  it('drops a key that is not base:<address>', () => {
    const body = { coins: { [`ethereum:${A}`]: { price: 1, timestamp: 1796363814 }, 'base:0x12': { price: 1, timestamp: 1796363814 }, [`coingecko:nvidia`]: { price: 1, timestamp: 1796363814 } } };
    expect(parseLlamaPrices(body, READ_MS)).toEqual([]);
  });

  it('drops a price timestamped more than an hour after the read, as a millisecond timestamp is', () => {
    const s = READ_MS / 1000;
    const k = (i: number) => `base:0xb2${String(i).padStart(38, '0')}`;
    const body = { coins: { [k(1)]: { price: 1, timestamp: s + 3600 }, [k(2)]: { price: 1, timestamp: s + 3601 }, [k(3)]: { price: 1, timestamp: s * 1000 } } };
    expect(parseLlamaPrices(body, READ_MS)!.map((p) => p.address)).toEqual([k(1).slice(5)]);
  });

  it('a body without a coins object is no answer (null); an empty coins is an answer with no price', () => {
    expect(parseLlamaPrices({ error: 'URL too long' }, READ_MS)).toBeNull();
    expect(parseLlamaPrices(null, READ_MS)).toBeNull();
    expect(parseLlamaPrices([], READ_MS)).toBeNull();
    expect(parseLlamaPrices({ coins: [] }, READ_MS)).toBeNull();
    expect(parseLlamaPrices({ coins: {} }, READ_MS)).toEqual([]);
  });
});

describe('buildMarket', () => {
  it('values a token at price × raw supply / 10^decimals; the multiplier is not applied again', () => {
    const m = buildMarket([tok('NVDAc', { supply: '7394032522065', multiplier: '1000537939576369481' })], [price('nvdac', 151.33)], READ, NOW);
    expect(m.version).toBe(MARKET_VERSION);
    expect([m.source, m.prices_read_at]).toEqual(['DefiLlama', READ]);
    expect(m.built_at).toBe(NOW);
    const r = m.rows[0]!;
    expect(r.usd).toBeCloseTo(11_189_389, 0);
    expect([r.price_usd, r.price_at, r.stale]).toEqual([151.33, '2026-12-03T08:55:53.000Z', false]);
  });

  it('matches addresses case-insensitively', () => {
    const m = buildMarket([tok('NVDAc', { address: addr('NVDAc').toUpperCase().replace('0X', '0x') })], [price('nvdac', 2)], READ, NOW);
    expect(m.rows[0]!.price_usd).toBe(2);
  });

  it('a price older than 72 hours is kept but not counted: stale, no value', () => {
    const m = buildMarket([tok('PMc', { supply: '25139250' })], [price('pmc', 4068.98, '2026-10-22T08:04:43.000Z')], READ, NOW);
    const r = m.rows[0]!;
    expect([r.price_usd, r.stale, r.usd]).toEqual([4068.98, true, null]);
    expect([m.priced, m.total_usd]).toEqual([0, null]);
  });

  it('a price exactly 72 hours old still counts', () => {
    const at = new Date(Date.parse(NOW) - STALE_AFTER_MS).toISOString();
    expect(buildMarket([tok('AAPLc')], [price('aaplc', 1, at)], READ, NOW).rows[0]!.stale).toBe(false);
  });

  it('a stored price whose time does not parse is stale, never counted (fails closed)', () => {
    const m = buildMarket([tok('NVDAc')], [price('nvdac', 150, 'not a time')], READ, NOW);
    expect([m.rows[0]!.stale, m.rows[0]!.usd, m.total_usd, m.priced]).toEqual([true, null, null, 0]);
  });

  it('a token without a price has no value and is not stale', () => {
    const r = buildMarket([tok('SNDKc', { multiplier: '8000000000000000000' })], [], READ, NOW).rows[0]!;
    expect([r.price_usd, r.price_at, r.usd, r.stale]).toEqual([null, null, null, false]);
  });

  it('a token with no supply outstanding has no value, never $0', () => {
    expect(buildMarket([tok('ZEROc', { supply: '0' })], [price('zeroc', 10)], READ, NOW).rows[0]!.usd).toBeNull();
  });

  it('a token never read has no value', () => {
    expect(buildMarket([tok('NEWc', { supply: null, multiplier: null })], [price('newc', 10)], READ, NOW).rows[0]!.usd).toBeNull();
  });

  it('7- and 30-day changes on raw supply, null without history or from zero', () => {
    const rows = buildMarket(
      [
        tok('Ac', { supply: '110', supply_7d_ago: '100', supply_30d_ago: '220' }),
        tok('Bc', { supply: '110', supply_7d_ago: null }),
        tok('Cc', { supply: '110', supply_7d_ago: '0' }),
      ],
      [],
      READ,
      NOW
    ).rows;
    const by = Object.fromEntries(rows.map((r) => [r.symbol, r]));
    expect([by.Ac!.change_7d_pct, by.Ac!.change_30d_pct]).toEqual([10, -50]);
    expect([by.Bc!.change_7d_pct, by.Bc!.change_30d_pct]).toEqual([null, null]);
    expect(by.Cc!.change_7d_pct).toBeNull();
  });

  it('two tokens with the same symbol are each priced by their own address', () => {
    const other = '0xb2' + '9'.repeat(38);
    const m = buildMarket([tok('TWOc'), tok('TWOc', { address: other })], [price('twoc', 5), { address: other, price_usd: 7, price_at: '2026-12-03T08:55:53.000Z' }], READ, NOW);
    expect(m.rows.map((r) => [r.address, r.price_usd])).toEqual([[other, 7], [addr('TWOc'), 5]]);
  });

  it('a price for an address no listed token has is ignored', () => {
    const m = buildMarket([tok('Ac')], [price('zzc', 5)], READ, NOW);
    expect([m.rows.length, m.priced, m.total_usd]).toEqual([1, 0, null]);
  });

  it('totals: priced rows summed, every input token counted, the read time as given', () => {
    const m = buildMarket([tok('Ac', { supply: '100000000' }), tok('Bc', { supply: '200000000' }), tok('Cc')], [price('ac', 10), price('bc', 1)], READ, NOW);
    expect([m.total_usd, m.priced, m.tokens, m.prices_read_at]).toEqual([12, 2, 3, READ]);
    expect(buildMarket([tok('Ac')], [], null, NOW).prices_read_at).toBeNull();
  });

  it('rows: value descending, then unpriced by shares descending, then symbol', () => {
    const rows = buildMarket(
      [
        tok('Lowc', { supply: '100000000' }),
        tok('Highc', { supply: '100000000' }),
        tok('Smallc', { supply: '100000000' }),
        tok('Splitc', { supply: '100000000', multiplier: '8000000000000000000' }),
        tok('Bigc', { supply: '500000000' }),
        tok('Samec', { supply: '100000000' }),
      ],
      [price('lowc', 1), price('highc', 50)],
      READ,
      NOW
    ).rows;
    // Splitc: 1 token × 8 = 8 shares; Bigc 5 shares; Samec and Smallc 1 share each, by symbol.
    expect(rows.map((r) => r.symbol)).toEqual(['Highc', 'Lowc', 'Splitc', 'Bigc', 'Samec', 'Smallc']);
  });
});

describe('isStale', () => {
  const now = Date.parse(NOW);
  it('older than 72 hours, or a time that does not parse', () => {
    expect(isStale(new Date(now - STALE_AFTER_MS).toISOString(), now)).toBe(false);
    expect(isStale(new Date(now - STALE_AFTER_MS - 1000).toISOString(), now)).toBe(true);
    expect(isStale('', now)).toBe(true);
    expect(isStale('soon', now)).toBe(true);
  });
});

describe('marketAsOf', () => {
  const at = (h: number) => new Date(Date.parse(NOW) + h * 3_600_000).toISOString();
  const m = buildMarket(
    [tok('BIGc'), tok('SMLc'), tok('NOPc')],
    [price('bigc', 100, at(-1)), price('smlc', 10, at(-48))],
    READ,
    NOW,
  );

  it('the row as built while no counted price has aged past 72 hours', () => {
    expect(marketAsOf(m, Date.parse(at(20)))).toBe(m);
  });

  it('a price that has aged past 72 hours since the build is no longer counted: total, priced and order follow', () => {
    const later = marketAsOf(m, Date.parse(at(30)));
    // Unpriced rows follow the priced ones by shares, then symbol, as buildMarket orders them.
    expect(later.rows.map((r) => [r.symbol, r.stale, r.usd])).toEqual([['BIGc', false, 100_000], ['NOPc', false, null], ['SMLc', true, null]]);
    expect([later.total_usd, later.priced, later.tokens, later.built_at]).toEqual([100_000, 1, 3, NOW]);
  });

  it('every price aged past 72 hours: no total, never $0', () => {
    const later = marketAsOf(m, Date.parse(at(80)));
    expect([later.total_usd, later.priced]).toEqual([null, 0]);
    expect(later.rows.every((r) => r.usd === null)).toBe(true);
  });
});

describe('carriedPrices', () => {
  const built = buildMarket([tok('Ac'), tok('Bc'), tok('OLDc'), tok('NOPc')], [price('ac', 10), price('bc', 2), price('oldc', 4, '2026-10-22T08:04:43.000Z')], READ, NOW);

  it("the previous build's prices, stale ones too, and its read time", () => {
    const c = carriedPrices(JSON.stringify(built));
    expect(c.read_at).toBe(READ);
    expect(c.prices.sort((a, b) => a.address.localeCompare(b.address))).toEqual(
      [price('ac', 10), price('bc', 2), price('oldc', 4, '2026-10-22T08:04:43.000Z')].sort((a, b) => a.address.localeCompare(b.address))
    );
  });

  it('a row of another version (the CoinGecko one) carries nothing', () => {
    const v1 = { ...built, version: 1, source: 'CoinGecko', ambiguous: [] };
    expect(carriedPrices(JSON.stringify(v1))).toEqual({ prices: [], read_at: null });
  });

  it('no row, or one that does not parse, carries nothing', () => {
    expect(carriedPrices(null)).toEqual({ prices: [], read_at: null });
    expect(carriedPrices('{')).toEqual({ prices: [], read_at: null });
    expect(carriedPrices('null')).toEqual({ prices: [], read_at: null });
    expect(carriedPrices(JSON.stringify({ version: MARKET_VERSION, source: 'DefiLlama', rows: 'x' }))).toEqual({ prices: [], read_at: null });
  });
});
