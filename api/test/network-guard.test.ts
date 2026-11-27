/**
 * The test pool has no network: test/setup-x402.ts replaces the global fetch() with the mocked
 * CDP facilitator (test/helpers/x402.ts), which throws on anything it does not answer. These checks
 * fail loudly if that stand-in is ever not in place, before any test can reach a real host.
 */
import { describe, it, expect } from 'vitest';
import { facilitatorFetch } from './helpers/x402.js';

describe('the test network guard', () => {
  it('the global fetch() is the mocked facilitator', () => {
    expect(globalThis.fetch).toBe(facilitatorFetch);
  });

  it.each([
    'https://example.com/',
    'https://x402.org/facilitator/supported',
    'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources',
    'https://api.cdp.coinbase.com/platform/v1/x402/supported',
  ])('%s: refused without leaving the process', async (url) => {
    await expect(fetch(url)).rejects.toThrow(/network disabled|unexpected facilitator call/);
  });

  it('/verify and /settle with no queued answer are refused, not forwarded', async () => {
    for (const path of ['/verify', '/settle']) {
      await expect(fetch(`https://api.cdp.coinbase.com/platform/v2/x402${path}`, { method: 'POST', body: '{}' })).rejects.toThrow(
        /no answer queued/
      );
    }
  });
});
