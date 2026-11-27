import { describe, it, expect } from 'vitest';
import { createPublicClient, custom, encodeFunctionData, parseAbi, padHex, toHex } from 'viem';
import { makeClients, resolveAnchors, readTokenState, type Clients } from '../src/chain.js';
import { MULTIPLIER_SELECTOR, type Env } from '../src/env.js';

const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);

const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });

const TOKEN_A = '0x1111111111111111111111111111111111111111';
const TOKEN_B = '0x2222222222222222222222222222222222222222';
const TOKEN_NO_TREASURY = '0x3333333333333333333333333333333333333333';
const TOKEN_ERR = '0x4444444444444444444444444444444444444444';
const TOKEN_MULT = '0x5555555555555555555555555555555555555555';
const TREASURY_1 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TREASURY_2 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function totalSupplyData() {
  return encodeFunctionData({ abi: erc20, functionName: 'totalSupply' });
}
function balanceOfData(addr: string) {
  return encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [addr as `0x${string}`] });
}
function callKey(to: string, data: string) {
  return `${to.toLowerCase()}|${data.toLowerCase()}`;
}

// retryCount: 0 mirrors PINNED_BATCH: without it viem would retry each mocked failure up to 4x
// before the module under test sees it.
function mockPinned(handlers: Record<string, () => string>) {
  return createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: any) => {
          if (method === 'eth_call') {
            const { to, data } = params[0];
            const key = callKey(to, data);
            const handler = handlers[key];
            if (!handler) throw new Error(`unmocked eth_call ${key}`);
            return handler();
          }
          throw new Error(`unmocked method ${method}`);
        },
      },
      { retryCount: 0 }
    ),
  });
}

describe('readTokenState', () => {
  it('decodes totalSupply and sums balanceOf across multiple known treasuries', async () => {
    const client = mockPinned({
      [callKey(TOKEN_B, totalSupplyData())]: () => u256(1_000_000n),
      [callKey(TOKEN_B, balanceOfData(TREASURY_1))]: () => u256(100n),
      [callKey(TOKEN_B, balanceOfData(TREASURY_2))]: () => u256(250n),
      [callKey(TOKEN_B, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens = [{ address: TOKEN_B, treasuries: [TREASURY_1, TREASURY_2] }];
    const state = await readTokenState(client, tokens, 12345n);
    const entry = state.get(TOKEN_B)!;
    expect(entry.totalSupply).toBe(1_000_000n);
    expect(entry.treasuryBalance).toBe(350n);
    expect(entry.uiMultiplier).toBeNull();
  });

  it('returns null treasuryBalance (and makes no balanceOf call) for a token with no known treasuries', async () => {
    const client = mockPinned({
      [callKey(TOKEN_NO_TREASURY, totalSupplyData())]: () => u256(500n),
      [callKey(TOKEN_NO_TREASURY, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens = [{ address: TOKEN_NO_TREASURY, treasuries: [] }];
    const state = await readTokenState(client, tokens, 1n);
    const entry = state.get(TOKEN_NO_TREASURY)!;
    expect(entry.totalSupply).toBe(500n);
    expect(entry.treasuryBalance).toBeNull();
  });

  it('decodes a successful uiMultiplier raw-selector call', async () => {
    const client = mockPinned({
      [callKey(TOKEN_MULT, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_MULT, MULTIPLIER_SELECTOR)]: () => u256(940000n),
    });
    const tokens = [{ address: TOKEN_MULT, treasuries: [] }];
    const state = await readTokenState(client, tokens, 1n);
    expect(state.get(TOKEN_MULT)!.uiMultiplier).toBe(940000n);
  });

  it('records a reverting uiMultiplier call as null (legitimate for non-multiplier tokens)', async () => {
    const client = mockPinned({
      [callKey(TOKEN_NO_TREASURY, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_NO_TREASURY, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted: unknown selector');
      },
    });
    const tokens = [{ address: TOKEN_NO_TREASURY, treasuries: [] }];
    const state = await readTokenState(client, tokens, 1n);
    expect(state.get(TOKEN_NO_TREASURY)!.uiMultiplier).toBeNull();
  });

  it('records a JSON-RPC code-3 revert (no "execution reverted" text) as null via typed classification', async () => {
    const client = mockPinned({
      [callKey(TOKEN_NO_TREASURY, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_NO_TREASURY, MULTIPLIER_SELECTOR)]: () => {
        // Raw JSON-RPC error body for a reverting eth_call; no 'execution reverted' text, so the code drives it.
        const err: any = new Error('VM Exception: revert');
        err.code = 3;
        throw err;
      },
    });
    const tokens = [{ address: TOKEN_NO_TREASURY, treasuries: [] }];
    const state = await readTokenState(client, tokens, 1n);
    expect(state.get(TOKEN_NO_TREASURY)!.uiMultiplier).toBeNull();
  });

  it('captures a transient uiMultiplier transport failure as a redacted Error, not null', async () => {
    const key = 'transport-fail-key-98765';
    const client = mockPinned({
      [callKey(TOKEN_NO_TREASURY, totalSupplyData())]: () => u256(1n),
      [callKey(TOKEN_NO_TREASURY, MULTIPLIER_SELECTOR)]: () => {
        throw new Error(
          `HttpRequestError: HTTP request failed. Status: 429 Too Many Requests URL: https://robinhood-mainnet.g.alchemy.com/v2/${key}`
        );
      },
    });
    (client.transport as any).url = `https://robinhood-mainnet.g.alchemy.com/v2/${key}`;

    const tokens = [{ address: TOKEN_NO_TREASURY, treasuries: [] }];
    const state = await readTokenState(client, tokens, 1n);
    const uiMultiplier = state.get(TOKEN_NO_TREASURY)!.uiMultiplier;

    expect(uiMultiplier).toBeInstanceOf(Error);
    expect((uiMultiplier as Error).message).toMatch(/429/);
    expect((uiMultiplier as Error).message).not.toContain(key);
    expect((uiMultiplier as Error).message).toContain('ALCHEMY_KEY_REDACTED');
  });

  it('captures a per-token totalSupply RPC error as Error, without failing the batch for other tokens', async () => {
    const client = mockPinned({
      [callKey(TOKEN_ERR, totalSupplyData())]: () => {
        throw new Error('CallExecutionError: boom');
      },
      [callKey(TOKEN_ERR, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
      [callKey(TOKEN_A, totalSupplyData())]: () => u256(42n),
      [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens = [
      { address: TOKEN_ERR, treasuries: [] },
      { address: TOKEN_A, treasuries: [] },
    ];
    const state = await readTokenState(client, tokens, 1n);

    const errEntry = state.get(TOKEN_ERR)!;
    expect(errEntry.totalSupply).toBeInstanceOf(Error);
    expect((errEntry.totalSupply as Error).message).toMatch(/boom/);

    // sibling token's own read is unaffected by TOKEN_ERR's failure
    const okEntry = state.get(TOKEN_A)!;
    expect(okEntry.totalSupply).toBe(42n);
  });

  it('captures a per-token treasuryBalance RPC error as Error without throwing', async () => {
    const client = mockPinned({
      [callKey(TOKEN_ERR, totalSupplyData())]: () => u256(7n),
      [callKey(TOKEN_ERR, balanceOfData(TREASURY_1))]: () => {
        throw new Error('CallExecutionError: treasury read failed');
      },
      [callKey(TOKEN_ERR, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    const tokens = [{ address: TOKEN_ERR, treasuries: [TREASURY_1] }];
    const state = await readTokenState(client, tokens, 1n);
    const entry = state.get(TOKEN_ERR)!;
    // totalSupply call succeeded independently of the treasuryBalance call failing
    expect(entry.totalSupply).toBe(7n);
    expect(entry.treasuryBalance).toBeInstanceOf(Error);
    expect((entry.treasuryBalance as Error).message).toMatch(/treasury read failed/);
  });

  it('redacts the Alchemy key out of a captured error message and stack', async () => {
    const key = 'super-secret-key-12345';
    const client = mockPinned({
      [callKey(TOKEN_ERR, totalSupplyData())]: () => {
        throw new Error(
          `HttpRequestError: fetch failed for url https://robinhood-mainnet.g.alchemy.com/v2/${key}`
        );
      },
      [callKey(TOKEN_ERR, MULTIPLIER_SELECTOR)]: () => {
        throw new Error('execution reverted');
      },
    });
    // Simulate what makeClients would have produced: a transport carrying the pinned Alchemy URL.
    (client.transport as any).url = `https://robinhood-mainnet.g.alchemy.com/v2/${key}`;

    const state = await readTokenState(client, [{ address: TOKEN_ERR, treasuries: [] }], 1n);
    const err = state.get(TOKEN_ERR)!.totalSupply as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain(key);
    expect(err.message).toContain('ALCHEMY_KEY_REDACTED');
  });

  describe('429 pacing (free-tier hardening, no Workers Paid)', () => {
    // `mockPinned` uses retryCount: 0, so each call is one transport attempt and call counts measure this module's retries.

    it('a 429-shaped totalSupply error is retried once and succeeds', async () => {
      let calls = 0;
      const client = mockPinned({
        [callKey(TOKEN_A, totalSupplyData())]: () => {
          calls += 1;
          if (calls === 1) throw new Error('HttpRequestError: HTTP request failed. Status: 429 Too Many Requests');
          return u256(999n);
        },
        [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
          throw new Error('execution reverted');
        },
      });
      const tokens = [{ address: TOKEN_A, treasuries: [] }];
      const state = await readTokenState(client, tokens, 1n);

      expect(state.get(TOKEN_A)!.totalSupply).toBe(999n); // recovered — not left as an Error
      expect(calls).toBe(2); // initial attempt (429) + exactly one retry-pass attempt (succeeds)
    }, 5_000);

    it('a CU/s-throttle totalSupply error (no "429" in the text) is retried once and succeeds', async () => {
      let calls = 0;
      const client = mockPinned({
        [callKey(TOKEN_A, totalSupplyData())]: () => {
          calls += 1;
          if (calls === 1) {
            throw new Error(
              'Details: Your app has exceeded its compute units per second capacity. If you have retries enabled, you can safely ignore this message.'
            );
          }
          return u256(999n);
        },
        [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
          throw new Error('execution reverted');
        },
      });
      const tokens = [{ address: TOKEN_A, treasuries: [] }];
      const state = await readTokenState(client, tokens, 1n);

      expect(state.get(TOKEN_A)!.totalSupply).toBe(999n); // recovered — not left as an Error
      expect(calls).toBe(2); // initial attempt (CU/s throttle) + exactly one retry-pass attempt (succeeds)
    }, 5_000);

    it('a "header not found" uiMultiplier error is retried once and succeeds', async () => {
      let calls = 0;
      const client = mockPinned({
        [callKey(TOKEN_A, totalSupplyData())]: () => u256(999n),
        [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
          calls += 1;
          if (calls === 1) {
            throw new Error('Missing or invalid parameters.\nDouble check you have provided the correct parameters.\n\nDetails: header not found');
          }
          return u256(10n ** 18n);
        },
      });
      const tokens = [{ address: TOKEN_A, treasuries: [] }];
      const state = await readTokenState(client, tokens, 1n);

      expect(state.get(TOKEN_A)!.uiMultiplier).not.toBeInstanceOf(Error);
      expect(calls).toBe(2); // initial attempt (header not found) + exactly one retry-pass attempt
    }, 5_000);

    it('a non-429 error is never retried (call count stays 1)', async () => {
      let calls = 0;
      const client = mockPinned({
        [callKey(TOKEN_ERR, totalSupplyData())]: () => {
          calls += 1;
          throw new Error('CallExecutionError: boom-not-a-rate-limit');
        },
        [callKey(TOKEN_ERR, MULTIPLIER_SELECTOR)]: () => {
          throw new Error('execution reverted');
        },
      });
      const tokens = [{ address: TOKEN_ERR, treasuries: [] }];
      const state = await readTokenState(client, tokens, 1n);

      expect(state.get(TOKEN_ERR)!.totalSupply).toBeInstanceOf(Error);
      expect((state.get(TOKEN_ERR)!.totalSupply as Error).message).toMatch(/boom-not-a-rate-limit/);
      expect(calls).toBe(1); // no retry attempted for a non-rate-limit failure
    });

    it('a 429 that persists through the retry stays a redacted Error', async () => {
      let calls = 0;
      const key = 'persistent-429-key';
      const client = mockPinned({
        [callKey(TOKEN_A, totalSupplyData())]: () => {
          calls += 1;
          throw new Error(`HttpRequestError: 429 Too Many Requests URL: https://robinhood-mainnet.g.alchemy.com/v2/${key}`);
        },
        [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: () => {
          throw new Error('execution reverted');
        },
      });
      (client.transport as any).url = `https://robinhood-mainnet.g.alchemy.com/v2/${key}`;

      const tokens = [{ address: TOKEN_A, treasuries: [] }];
      const state = await readTokenState(client, tokens, 1n);

      const totalSupply = state.get(TOKEN_A)!.totalSupply;
      expect(totalSupply).toBeInstanceOf(Error);
      expect((totalSupply as Error).message).toMatch(/429/);
      expect((totalSupply as Error).message).toContain('ALCHEMY_KEY_REDACTED'); // still redacted on the retry pass's own failure
      expect(calls).toBe(2); // initial attempt + exactly one retry — never more (not a loop)
    }, 5_000);

    it('only the 429-shaped field is retried, not a sibling that failed differently', async () => {
      let totalSupplyCalls = 0;
      let treasuryCalls = 0;
      const client = mockPinned({
        [callKey(TOKEN_ERR, totalSupplyData())]: () => {
          totalSupplyCalls += 1;
          if (totalSupplyCalls === 1) throw new Error('429 Too Many Requests');
          return u256(1n);
        },
        [callKey(TOKEN_ERR, balanceOfData(TREASURY_1))]: () => {
          treasuryCalls += 1;
          throw new Error('CallExecutionError: not a rate limit');
        },
        [callKey(TOKEN_ERR, MULTIPLIER_SELECTOR)]: () => {
          throw new Error('execution reverted');
        },
      });
      const tokens = [{ address: TOKEN_ERR, treasuries: [TREASURY_1] }];
      const state = await readTokenState(client, tokens, 1n);

      const entry = state.get(TOKEN_ERR)!;
      expect(entry.totalSupply).toBe(1n); // recovered via the tick-level pass
      expect(entry.treasuryBalance).toBeInstanceOf(Error); // untouched — not 429-shaped, no retry
      expect((entry.treasuryBalance as Error).message).toMatch(/not a rate limit/);
      expect(totalSupplyCalls).toBe(2); // initial (429) + one successful retry-pass attempt
      expect(treasuryCalls).toBe(1); // never retried — different failure reason
    }, 5_000);
  });
});

describe('resolveAnchors', () => {
  // Fixtures build only the two clients resolveAnchors reads. retryCount: 0 mirrors the production
  // client configs, so viem's own retry doesn't multiply each mocked failure.
  function mustNotBeCalledClient() {
    return createPublicClient({
      transport: custom(
        {
          request: async ({ method }: any) => {
            throw new Error(`resolveAnchors must not call this client (method: ${method})`);
          },
        },
        { retryCount: 0 }
      ),
    });
  }

  function workingBlockClient(
    safeBlock: { number: bigint; hash: string },
    finalizedBlock: { number: bigint; hash: string }
  ) {
    return createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: toHex(safeBlock.number), hash: safeBlock.hash };
              if (tag === 'finalized') return { number: toHex(finalizedBlock.number), hash: finalizedBlock.hash };
            }
            throw new Error(`unmocked ${method} ${JSON.stringify(params)}`);
          },
        },
        { retryCount: 0 }
      ),
    });
  }

  // The working mock sits on `pinned`, the client resolveAnchors must read; `logs` must not be called.
  function mockClients(
    safeBlock: { number: bigint; hash: string },
    finalizedBlock: { number: bigint; hash: string }
  ): Clients {
    return { pinned: workingBlockClient(safeBlock, finalizedBlock), logs: mustNotBeCalledClient() };
  }

  const SAFE = { number: 100n, hash: ('0x' + 'aa'.repeat(32)) as string };
  const FINALIZED = { number: 90n, hash: ('0x' + 'bb'.repeat(32)) as string };

  it('returns anchor=finalized, reading from clients.pinned (logs is must-not-be-called)', async () => {
    const clients = mockClients(SAFE, FINALIZED);
    const anchors = await resolveAnchors(clients);
    expect(anchors.anchor).toEqual(FINALIZED);
    expect(anchors.finalized).toEqual(FINALIZED);
  });

  it('requests only the finalized block (no safe-block call)', async () => {
    const tags: string[] = [];
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              tags.push(params[0]);
              if (params[0] === 'finalized') return { number: toHex(FINALIZED.number), hash: FINALIZED.hash };
              if (params[0] === 'safe') return { number: toHex(SAFE.number), hash: SAFE.hash };
            }
            throw new Error(`unmocked ${method}`);
          },
        },
        { retryCount: 0 }
      ),
    });
    const anchors = await resolveAnchors({ pinned, logs: mustNotBeCalledClient() });
    expect(anchors.anchor).toEqual(FINALIZED);
    expect(tags).toEqual(['finalized']);
  });

  describe('single retry on transient getBlock failure', () => {
    it('alchemy-finalized: fails once on pinned then succeeds on the retry: anchors are returned', async () => {
      let attempt = 0;
      const pinned = createPublicClient({
        transport: custom(
          {
            request: async ({ method, params }: any) => {
              if (method === 'eth_getBlockByNumber') {
                attempt += 1;
                // The first call fails; the retry succeeds.
                if (attempt <= 1) {
                  throw new Error("Cannot read properties of undefined (reading 'error')");
                }
                const tag = params[0];
                if (tag === 'safe') return { number: toHex(SAFE.number), hash: SAFE.hash };
                if (tag === 'finalized') return { number: toHex(FINALIZED.number), hash: FINALIZED.hash };
              }
              throw new Error(`unmocked ${method}`);
            },
          },
          { retryCount: 0 }
        ),
      });
      const logs = mustNotBeCalledClient();
      const clients: Clients = { pinned, logs };

      const anchors = await resolveAnchors(clients);
      expect(anchors.anchor).toEqual(FINALIZED);
      expect(anchors.finalized).toEqual(FINALIZED);
      expect(attempt).toBe(2); // initial call fails + one retry succeeds
    }, 60_000);

    it('alchemy-finalized: fails on the retry too: throws redacted, exactly one retry', async () => {
      let attempt = 0;
      const key = 'anchor-retry-fail-key';
      const pinned = createPublicClient({
        transport: custom(
          {
            request: async ({ method }: any) => {
              if (method === 'eth_getBlockByNumber') {
                attempt += 1;
                throw new Error(
                  `HttpRequestError: fetch failed for url https://robinhood-mainnet.g.alchemy.com/v2/${key}`
                );
              }
              throw new Error(`unmocked ${method}`);
            },
          },
          { retryCount: 0 }
        ),
      });
      // Simulate what makeClients would have produced: the SAME client that makes the failing
      // calls also carries the pinned Alchemy URL used for redaction.
      (pinned.transport as any).url = `https://robinhood-mainnet.g.alchemy.com/v2/${key}`;
      const logs = mustNotBeCalledClient();
      const clients: Clients = { pinned, logs };

      let caught: Error | undefined;
      try {
        await resolveAnchors(clients);
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught!.message).not.toContain(key);
      expect(caught!.message).toContain('ALCHEMY_KEY_REDACTED');
      expect(attempt).toBe(2); // initial call + exactly one retry — never more
    }, 60_000);
  });
});

describe('makeClients', () => {
  const baseEnv = {
    DB: {} as any,
    RH_RPC: 'https://rpc.mainnet.chain.robinhood.com',
    ANCHOR_MODE: 'alchemy-finalized',
    ALCHEMY_KEY: 'test-alchemy-key-xyz',
  };

  it('alchemy-finalized mode with ALCHEMY_KEY present: pinned points at the Alchemy endpoint', () => {
    const { pinned } = makeClients(baseEnv as Env);
    expect((pinned.transport as any).url).toBe(
      `https://robinhood-mainnet.g.alchemy.com/v2/${baseEnv.ALCHEMY_KEY}`
    );
  });

  it('alchemy-finalized mode with ALCHEMY_KEY missing: throws instead of silently falling back to the public RPC', () => {
    const env = { ...baseEnv, ALCHEMY_KEY: undefined };
    expect(() => makeClients(env as Env)).toThrow(/ALCHEMY_KEY/);
  });

  it('alchemy-finalized mode with ALCHEMY_KEY as empty string: throws', () => {
    const env = { ...baseEnv, ALCHEMY_KEY: '' };
    expect(() => makeClients(env as Env)).toThrow(/ALCHEMY_KEY/);
  });

  it('the missing-key error never embeds a key value', () => {
    const env = { ...baseEnv, ALCHEMY_KEY: undefined };
    try {
      makeClients(env as Env);
      throw new Error('expected makeClients to throw');
    } catch (e) {
      expect((e as Error).message).not.toContain('undefined/v2');
    }
  });

  // 'safe' + '-promote' is the removed public-RPC mode; it must now be rejected like any other.
  it.each(['safe' + '-promote', 'unknown-mode', ''])('rejects ANCHOR_MODE=%j even with ALCHEMY_KEY set (fail closed)', (mode) => {
    const env = { ...baseEnv, ANCHOR_MODE: mode };
    expect(() => makeClients(env as Env)).toThrow(/ANCHOR_MODE/);
  });

  describe('logs client (dedicated non-batch client for eth_getLogs)', () => {
    // `batch` isn't observable on the transport, so retryCount/timeout stand in for "the non-batch
    // config was applied".

    it('is present and pinned to env.RH_RPC regardless of ANCHOR_MODE', () => {
      const { logs } = makeClients(baseEnv as Env);
      expect((logs.transport as any).url).toBe(baseEnv.RH_RPC);
      expect(logs.transport.type).toBe('http');
    });

    it('disables viem\'s client-level retry (retryCount: 0); ingest\'s withRetry is the only layer', () => {
      const { logs, pinned } = makeClients(baseEnv as Env);
      expect((logs.transport as any).retryCount).toBe(0);
      // `logs` is a separate client on the public RPC, not `pinned` under a second name.
      expect((logs.transport as any).url).not.toBe((pinned.transport as any).url);
    });

    it('sets an explicit 20s timeout (viem default is 10s)', () => {
      const { logs, pinned } = makeClients(baseEnv as Env);
      expect((logs.transport as any).timeout).toBe(20_000);
      expect((pinned.transport as any).timeout).not.toBe(20_000);
    });

    it('is a distinct client instance from the pinned client', () => {
      const { logs, pinned } = makeClients(baseEnv as Env);
      expect(logs).not.toBe(pinned);
    });
  });
});

const priceAbi = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function oraclePaused() view returns (bool)',
]);
const FEED = '0xfeedfeedfeedfeedfeedfeedfeedfeedfeedfeed';
const roundData = () => encodeFunctionData({ abi: priceAbi, functionName: 'latestRoundData' });
const pausedData = () => encodeFunctionData({ abi: priceAbi, functionName: 'oraclePaused' });
const round = (answer: bigint, updatedAt: bigint) =>
  ('0x' + [1n, answer, 0n, updatedAt, 1n].map((v) => u256(v).slice(2)).join('')) as `0x${string}`;
const reverts = () => {
  throw new Error('execution reverted');
};
const baseHandlers = (extra: Record<string, () => string>) => ({
  [callKey(TOKEN_A, totalSupplyData())]: () => u256(1_000n),
  [callKey(TOKEN_A, MULTIPLIER_SELECTOR)]: reverts,
  ...extra,
});
const priced = [{ address: TOKEN_A, treasuries: [], priceFeed: { feed: FEED, decimals: 8 } }];

describe('readTokenState price annotation', () => {
  it('returns the price when the feed answers', async () => {
    const client = mockPinned(baseHandlers({
      [callKey(FEED, roundData())]: () => round(23_791_728_091n, 1_791_206_126n),
      [callKey(TOKEN_A, pausedData())]: () => u256(0n),
    }));
    const s = (await readTokenState(client, priced, 1n)).get(TOKEN_A)!;
    expect(s.price).toEqual({ answer: 23_791_728_091n, decimals: 8, updatedAt: 1_791_206_126, paused: false });
  });

  it('null price, and no feed call, when the token has no feed', async () => {
    const client = mockPinned(baseHandlers({})); // any feed call would throw "unmocked eth_call"
    const s = (await readTokenState(client, [{ address: TOKEN_A, treasuries: [] }], 1n)).get(TOKEN_A)!;
    expect(s.price).toBeNull();
    expect(s.totalSupply).toBe(1_000n);
  });

  it('null price when the feed answer is not positive', async () => {
    const client = mockPinned(baseHandlers({
      [callKey(FEED, roundData())]: () => round(0n, 1_791_206_126n),
      [callKey(TOKEN_A, pausedData())]: () => u256(0n),
    }));
    expect((await readTokenState(client, priced, 1n)).get(TOKEN_A)!.price).toBeNull();
  });

  it('an Error price when the feed reverts, with supply still read', async () => {
    const client = mockPinned(baseHandlers({
      [callKey(FEED, roundData())]: reverts,
      [callKey(TOKEN_A, pausedData())]: () => u256(0n),
    }));
    const s = (await readTokenState(client, priced, 1n)).get(TOKEN_A)!;
    expect(s.price).toBeInstanceOf(Error);
    expect(s.totalSupply).toBe(1_000n);
  });

  it('paused=false when the token does not implement oraclePaused', async () => {
    const client = mockPinned(baseHandlers({
      [callKey(FEED, roundData())]: () => round(5n, 7n),
      [callKey(TOKEN_A, pausedData())]: reverts,
    }));
    expect((await readTokenState(client, priced, 1n)).get(TOKEN_A)!.price).toEqual({ answer: 5n, decimals: 8, updatedAt: 7, paused: false });
  });

  it('paused=true is carried through', async () => {
    const client = mockPinned(baseHandlers({
      [callKey(FEED, roundData())]: () => round(5n, 7n),
      [callKey(TOKEN_A, pausedData())]: () => u256(1n),
    }));
    expect(((await readTokenState(client, priced, 1n)).get(TOKEN_A)!.price as { paused: boolean }).paused).toBe(true);
  });
});
