import { describe, it, expect, afterEach } from 'vitest';
import { withFetchCounting } from '../src/index.js';

describe('withFetchCounting under overlapping ticks', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('restores the original fetch whichever tick finishes first, and counts each tick\'s own calls', async () => {
    let underlying = 0;
    const stub = (async () => {
      underlying += 1;
      return new Response('ok');
    }) as typeof fetch;
    globalThis.fetch = stub;

    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const gateB = new Promise<void>((r) => (releaseB = r));
    let countA = -1;
    let countB = -1;

    const a = withFetchCounting(async (get) => {
      await fetch('https://a.invalid/1');
      await gateA;
      countA = get();
    });
    const b = withFetchCounting(async (get) => {
      await fetch('https://b.invalid/1');
      await gateB;
      await fetch('https://b.invalid/2');
      countB = get();
    });
    await Promise.resolve();

    releaseA(); // A started first and ends first: the order that leaks a wrapper
    await a;
    releaseB();
    await b;

    expect(globalThis.fetch).toBe(stub);
    expect(underlying).toBe(3);
    expect(countA).toBe(2); // A's own call plus B's call made while both ran
    expect(countB).toBe(2); // B's two calls (A's first call predates B)
  });

  it('restores the original fetch after a single run and after a throw', async () => {
    const stub = (async () => new Response('ok')) as typeof fetch;
    globalThis.fetch = stub;
    await withFetchCounting(async () => {});
    expect(globalThis.fetch).toBe(stub);
    await expect(withFetchCounting(async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(globalThis.fetch).toBe(stub);
  });
});
