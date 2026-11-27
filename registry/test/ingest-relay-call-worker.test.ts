import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * callWorker's single retry when fetch() throws. callWorker reads WORKER_URL/DEBUG_TRIGGER_TOKEN at
 * module load, so this file sets them and imports the module dynamically, as
 * ingest-relay-fetch-chunk.test.ts does.
 */

const WORKER_URL = 'https://worker.test';
const TOKEN = 'ingest-relay-call-worker-test-token';
process.env.WORKER_URL = WORKER_URL;
process.env.DEBUG_TRIGGER_TOKEN = TOKEN;

const { callWorker } = await import('../../collector/scripts/ingest-relay.mjs');

type Step = { networkError: true } | { status: number; body: string };

describe('callWorker network retry', () => {
  let originalFetch: typeof fetch;
  let calls: Array<{ url: string; auth: string | null }>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    calls = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  function mockWorker(steps: Step[]) {
    let i = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      const step = steps[Math.min(i, steps.length - 1)];
      i += 1;
      if ('networkError' in step) throw new TypeError('fetch failed');
      return new Response(step.body, { status: step.status });
    }) as typeof fetch;
  }

  async function call(path: string, init?: RequestInit) {
    const promise = callWorker(path, init);
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(6000);
    return promise;
  }

  it('a fetch() that throws once is retried, and the second answer is returned', async () => {
    mockWorker([{ networkError: true }, { status: 200, body: '{"upToDate":true,"cursor":5}' }]);
    const result = await call('/__ingest/next');
    expect(result).toEqual({ status: 200, body: { upToDate: true, cursor: 5 } });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.url === `${WORKER_URL}/__ingest/next` && c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('waits before retrying: nothing is sent again until the 5 s pass', async () => {
    mockWorker([{ networkError: true }, { status: 200, body: '{}' }]);
    const promise = callWorker('/__tick', { method: 'POST' });
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    await promise;
    expect(calls).toHaveLength(2);
  });

  it('a connection dropped while reading the body is retried like a failed fetch()', async () => {
    let i = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push({ url: String(input), auth: null });
      i += 1;
      if (i === 1) return { status: 200, text: async () => { throw new TypeError('terminated'); } } as unknown as Response;
      return new Response('{"inserted":3,"cursor":9}', { status: 200 });
    }) as typeof fetch;
    const result = await call('/__ingest', { method: 'POST', body: '{}' });
    expect(result).toEqual({ status: 200, body: { inserted: 3, cursor: 9 } });
    expect(calls).toHaveLength(2);
  });

  it('two network failures in a row propagate (the run goes red), after exactly 2 attempts', async () => {
    mockWorker([{ networkError: true }]);
    await expect(call('/__tick', { method: 'POST' })).rejects.toThrow('fetch failed');
    expect(calls).toHaveLength(2);
  });

  it('an answer from the worker is never retried, whatever its status', async () => {
    mockWorker([{ status: 500, body: '{"error":"boom"}' }]);
    const result = await call('/__ingest', { method: 'POST', body: '{}' });
    expect(result).toEqual({ status: 500, body: { error: 'boom' } });
    expect(calls).toHaveLength(1);
  });

  it('a non-JSON answer still throws on the first attempt, without a retry', async () => {
    mockWorker([{ status: 502, body: '<html>bad gateway</html>' }]);
    await expect(call('/__ingest/next')).rejects.toThrow(/non-JSON \(status 502\)/);
    expect(calls).toHaveLength(1);
  });
});
