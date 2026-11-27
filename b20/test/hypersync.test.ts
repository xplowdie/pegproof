import { describe, it, expect } from 'vitest';
import { fetchLogs, HyperSyncRateLimited } from '../src/hypersync.js';
import type { LogFilter } from '../src/core/filters.js';
import fixture from './fixtures/hypersync-sample.json' with { type: 'json' };

const SECRET = 'test-token-not-real-123';
const URL_ = 'https://8453.hypersync.xyz/query';
const FILTERS: LogFilter[] = [{ address: ['0xb20000000000000000000078ee7ce2fe4908108c'], topics: [['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'], null, ['0x' + '00'.repeat(32)]] }];
const noSleep = async () => {};

function fakeFetch(responses: Response[], seen: { url: string; init: RequestInit }[] = []): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return responses.shift() ?? new Response('no more', { status: 500 });
  }) as typeof fetch;
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('HyperSync client', () => {
  it('maps the fixture to RawLogs with time and transaction fields', async () => {
    const r = await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 10, filters: FILTERS, fetchFn: fakeFetch([ok({ ...fixture, next_block: 11, archive_height: 99 })]), sleepFn: noSleep });
    expect(r.logs).toHaveLength(30);
    const first = r.logs[0]!;
    expect(first.block).toBe(49524342);
    expect(first.blockTime).toBe(0x6a71b9cf);
    expect(first.txFrom).toBe('0xb5ef91ce939f2c390cff462bb231e74bb228deb4');
    expect(first.txTo).toBe('0xd1ca4dacdf3231011d175351f1f02d15c7c5664c');
    expect(first.topics.every((t) => typeof t === 'string')).toBe(true);
    expect(first.address).toBe(first.address.toLowerCase());
  });

  it('asks for an inclusive range: to_block is the last block plus one', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    await fetchLogs({ url: URL_, token: SECRET, fromBlock: 100, toBlock: 199, filters: FILTERS, fetchFn: fakeFetch([ok({ data: [], next_block: 200, archive_height: 300 })], seen), sleepFn: noSleep });
    const body = JSON.parse(String(seen[0]!.init.body));
    expect(body.from_block).toBe(100);
    expect(body.to_block).toBe(200);
    expect(body.logs[0].topics).toEqual([FILTERS[0]!.topics[0], [], FILTERS[0]!.topics[2]]);
    expect(body.field_selection.block).toEqual(['number', 'timestamp']);
    expect(body.field_selection.transaction).toEqual(['block_number', 'hash', 'from', 'to']);
  });

  it('sends the token only in the Authorization header', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 2, filters: FILTERS, fetchFn: fakeFetch([ok({ data: [], next_block: 3, archive_height: 3 })], seen), sleepFn: noSleep });
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`);
    expect(String(seen[0]!.init.body)).not.toContain(SECRET);
    expect(seen[0]!.url).not.toContain(SECRET);
  });

  it('a 401 throws an error that does not contain the token', async () => {
    const err = await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 2, filters: FILTERS, fetchFn: fakeFetch([new Response(`bad token ${SECRET}`, { status: 401 })]), sleepFn: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain('401');
    expect(String(err.message)).not.toContain(SECRET);
  });

  it('a 429 is retried once after a back-off, then reported as rate limited', async () => {
    const waits: number[] = [];
    const sleepFn = async (ms: number) => void waits.push(ms);
    const r = await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 2, filters: FILTERS, fetchFn: fakeFetch([new Response('', { status: 429 }), ok({ data: [], next_block: 3, archive_height: 3 })]), sleepFn });
    expect(r.nextBlock).toBe(3);
    expect(waits).toEqual([30_000]);
    const err = await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 2, filters: FILTERS, fetchFn: fakeFetch([new Response('', { status: 429 }), new Response('', { status: 429 })]), sleepFn }).catch((e) => e);
    expect(err).toBeInstanceOf(HyperSyncRateLimited);
  });

  it('a log whose block time is missing is refused, never stored as time 0', async () => {
    const chunk = { logs: [{ block_number: 5, transaction_hash: '0x' + 'ab'.repeat(32), log_index: 0, address: '0xb2', data: '0x', topic0: '0x' + '11'.repeat(32) }], transactions: [], blocks: [] };
    const err = await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 9, filters: FILTERS, fetchFn: fakeFetch([ok({ data: [chunk], next_block: 10, archive_height: 10 })]), sleepFn: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toMatch(/time of block 5/);
  });

  it('returns next_block so the caller can page', async () => {
    const r = await fetchLogs({ url: URL_, token: SECRET, fromBlock: 1, toBlock: 1000, filters: FILTERS, fetchFn: fakeFetch([ok({ data: [], next_block: 400, archive_height: 5000 })]), sleepFn: noSleep });
    expect(r).toEqual({ logs: [], nextBlock: 400, archiveHeight: 5000 });
  });
});
