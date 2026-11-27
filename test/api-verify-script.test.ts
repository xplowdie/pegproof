import { describe, it, expect } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readdirSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyScript, SELECTORS, type VerifyScriptInput } from '../api/src/render/verify-script.js';

/**
 * The downloadable check script (`GET /t/{ticker}/verify.sh`), run for real with `sh` against a
 * stand-in JSON-RPC node, so what it prints and how it exits are tested, not just its text.
 */
const TOKEN = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const FEED = '0x379ec4f7c378f34a1b47e4f3cbebcbac3e8e9f15';

const BASE: VerifyScriptInput = {
  ticker: 'NVDA',
  address: TOKEN,
  decimals: 18,
  block: 82_388_144,
  totalSupply: '74525479101910000000000',
  uiMultiplier: '1000775159164630595',
  feed: { address: FEED, decimals: 8 },
  priceAnswer: '23933000000',
  pricePaused: 0,
};

const word = (v: bigint) => v.toString(16).padStart(64, '0');

interface Chain {
  supply: bigint;
  multiplier: bigint;
  paused: bigint;
  answer: bigint;
  /** every call answers with a JSON-RPC error, as a node without state at the block does */
  fail?: boolean;
  /** what eth_chainId answers; Robinhood Chain (4663) when not set */
  chainId?: string;
}

const CHAIN: Chain = { supply: 74525479101910000000000n, multiplier: 1000775159164630595n, paused: 0n, answer: 23933000000n };

/** A JSON-RPC node that answers eth_call for the four selectors and records every request. */
async function fakeNode(chain: Chain): Promise<{ url: string; calls: { to: string; data: string; block: string }[]; close: () => Promise<void> }> {
  const calls: { to: string; data: string; block: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body) as { id: number; method: string; params: [{ to: string; data: string }, string] };
      res.setHeader('content-type', 'application/json');
      if (msg.method === 'eth_chainId') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: chain.chainId ?? '0x1237' }));
        return;
      }
      const [{ to, data }, block] = msg.params;
      calls.push({ to, data, block });
      const result =
        chain.fail ? null
        : data === SELECTORS.totalSupply ? word(chain.supply)
        : data === SELECTORS.uiMultiplier ? word(chain.multiplier)
        : data === SELECTORS.oraclePaused ? word(chain.paused)
        : data === SELECTORS.latestRoundData ? word(7n) + word(chain.answer) + word(1n) + word(2n) + word(7n)
        : null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(result === null ? { jsonrpc: '2.0', id: msg.id, error: { code: 3, message: 'execution reverted' } } : { jsonrpc: '2.0', id: msg.id, result: `0x${result}` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, calls, close: () => new Promise((r) => server.close(() => r())) };
}

/** A PATH holding every program on this machine's PATH except `omit`, as on a system without it. */
function pathWithout(omit: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'pathwithout-'));
  for (const d of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
    let names: string[] = [];
    try { names = readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (n === omit || existsSync(join(dir, n))) continue;
      try { symlinkSync(join(d, n), join(dir, n)); } catch { /* unreadable entry */ }
    }
  }
  return dir;
}

function runSh(script: string, rpc: string, path = process.env.PATH ?? '/usr/bin:/bin'): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child: ChildProcessWithoutNullStreams = spawn('/bin/sh', [], { env: { PATH: path, PEGPROOF_RPC: rpc } as unknown as NodeJS.ProcessEnv, stdio: 'pipe' });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('close', (code: number | null) => resolve({ code, out }));
    child.stdin.end(script);
  });
}

describe('verify.sh, run with sh against a JSON-RPC node', () => {
  it('reads every value at the snapshot block, prints each next to pegproof\'s, and exits 0 when all match', async () => {
    const node = await fakeNode(CHAIN);
    try {
      const { code, out } = await runSh(verifyScript(BASE)!, node.url);
      expect(code).toBe(0);
      expect(out.match(/MATCH/g)!.length).toBe(4);
      expect(out).not.toContain('DIFFERS');
      expect(out).toContain('pegproof read: 74525479101910000000000');
      expect(out).toContain('chain says:    74525479101910000000000');
      expect(out).toContain('pegproof read: false');
      expect(out).toContain('Shares outstanding, from the chain\'s values: 74583.24');
      expect(out).toContain('Value estimate, from the chain\'s values: $17836182.91');
      expect(out).toContain('All values match what pegproof read at block 82388144.');
      expect(node.calls.length).toBe(4);
      for (const c of node.calls) expect(c.block).toBe('0x4e924b0');
      expect(node.calls.find((c) => c.data === SELECTORS.latestRoundData)!.to).toBe(FEED);
    } finally {
      await node.close();
    }
  }, 20_000);

  it('says DIFFERS and exits 1 when the chain disagrees', async () => {
    const node = await fakeNode({ ...CHAIN, supply: CHAIN.supply + 1n });
    try {
      const { code, out } = await runSh(verifyScript(BASE)!, node.url);
      expect(code).toBe(1);
      expect(out).toContain('DIFFERS');
      expect(out).toContain('Some values differ.');
    } finally {
      await node.close();
    }
  }, 20_000);

  it('says NOT CHECKED, never DIFFERS, and exits 2 when the node gives no answer', async () => {
    const node = await fakeNode({ ...CHAIN, fail: true });
    try {
      const { code, out } = await runSh(verifyScript(BASE)!, node.url);
      expect(code).toBe(2);
      expect(out).not.toContain('DIFFERS');
      expect(out.match(/NOT CHECKED/g)!.length).toBe(4);
      expect(out).toContain('Some values could not be checked');
      expect(out).not.toContain('Some values differ');
    } finally {
      await node.close();
    }
  }, 20_000);

  it('stops before any call, says what is missing and exits 2 when bc is not installed', async () => {
    const node = await fakeNode(CHAIN);
    try {
      const { code, out } = await runSh(verifyScript(BASE)!, node.url, pathWithout('bc'));
      expect(code).toBe(2);
      expect(out).toContain('needs bc');
      expect(out).not.toContain('DIFFERS');
      expect(node.calls.length).toBe(0);
    } finally {
      await node.close();
    }
  }, 20_000);

  it('without a price feed it reads only the token, and without an observed multiplier it compares nothing for it', async () => {
    const node = await fakeNode(CHAIN);
    try {
      const { code, out } = await runSh(verifyScript({ ...BASE, feed: null, priceAnswer: null, pricePaused: null, uiMultiplier: null })!, node.url);
      expect(code).toBe(0);
      expect(node.calls.map((c) => c.data).sort()).toEqual([SELECTORS.totalSupply, SELECTORS.uiMultiplier].sort());
      expect(out).toContain('pegproof observed no multiplier for this token');
      expect(out.match(/MATCH/g)!.length).toBe(1);
      expect(out).not.toContain('Value estimate');
    } finally {
      await node.close();
    }
  }, 20_000);

  it('prints amounts below 1 with a leading zero and a literal dollar sign', async () => {
    const small = { ...CHAIN, supply: 50000000000000000n, multiplier: 10n ** 18n, answer: 1000000000n };
    const node = await fakeNode(small);
    try {
      const { out } = await runSh(verifyScript({ ...BASE, totalSupply: '50000000000000000', uiMultiplier: '1000000000000000000', priceAnswer: '1000000000' })!, node.url);
      expect(out).toContain("Shares outstanding, from the chain's values: 0.05\n");
      expect(out).toContain("Value estimate, from the chain's values: $0.50\n");
    } finally {
      await node.close();
    }
  }, 20_000);

  it('prints no value estimate, never $0, when the chain says there is no supply', async () => {
    const node = await fakeNode({ ...CHAIN, supply: 0n });
    try {
      const { code, out } = await runSh(verifyScript({ ...BASE, totalSupply: '0' })!, node.url);
      expect(code).toBe(0);
      expect(out).not.toContain('Value estimate');
      expect(out).not.toContain('$0');
    } finally {
      await node.close();
    }
  }, 20_000);

  it('stops before any eth_call and exits 2 when the node is not on Robinhood Chain', async () => {
    const node = await fakeNode({ ...CHAIN, chainId: '0x1' });
    try {
      const { code, out } = await runSh(verifyScript(BASE)!, node.url);
      expect(code).toBe(2);
      expect(out).toContain('is not Robinhood Chain');
      expect(out).not.toContain('DIFFERS');
      expect(node.calls.length).toBe(0);
    } finally {
      await node.close();
    }
  }, 20_000);

  it('uses its own default node when PEGPROOF_RPC is not set', () => {
    const s = verifyScript(BASE)!;
    expect(s.startsWith('#!/bin/sh\n')).toBe(true);
    expect(s).toContain('RPC_URL=https://rpc.mainnet.chain.robinhood.com');
    expect(s).toContain('if [ -n "$PEGPROOF_RPC" ]; then RPC_URL=$PEGPROOF_RPC; fi');
    expect(s).not.toContain('"$RPC"');
    expect(s).not.toMatch(/\bcast\b/);
  });
});

describe('verifyScript refuses values that are not what they claim to be', () => {
  const bad: Partial<VerifyScriptInput>[] = [
    { address: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9ee"; rm -rf ~; "' },
    { address: '0x123' },
    { totalSupply: '1; reboot' },
    { totalSupply: '' },
    { uiMultiplier: '$(id)' },
    { priceAnswer: '1e9' },
    { feed: { address: '`id`', decimals: 8 } },
    { feed: { address: FEED, decimals: 1.5 } },
    { block: -1 },
    { block: 1.5 },
    { decimals: 100 },
    { ticker: 'NVDA\nrm -rf /' },
    { pricePaused: 2 },
  ];
  for (const b of bad) {
    it(`returns null for ${JSON.stringify(b)}`, () => {
      expect(verifyScript({ ...BASE, ...b })).toBeNull();
    });
  }

  it('accepts a checksummed address by lower-casing it', () => {
    expect(verifyScript({ ...BASE, address: '0xD0601CE157DB5BDC3162BBAC2A2C8AF5320D9EEC' })).toContain(`TOKEN=${TOKEN}`);
  });
});
