import { runRead } from '../scripts/read.js';
import { runUses } from '../scripts/uses.js';
import { isMain, uiAmount } from '../scripts/cli-common.js';
import { pathToFileURL } from 'node:url';
import reference from './fixtures/tx-reference.json' with { type: 'json' };
import type { RpcClient } from '../src/rpc.js';
import aaplx from './fixtures/mint-aaplx.json' with { type: 'json' };
import mint from './fixtures/tx-mint.json' with { type: 'json' };
import create from './fixtures/tx-create_mint.json' with { type: 'json' };

const AAPLX = 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp';
const K7PT9 = '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj';

function client(handler: (method: string, params: any[]) => unknown): RpcClient {
  const fetchFn = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: handler(req.method, req.params) }));
  }) as typeof fetch;
  return { url: 'https://rpc.example', fetchFn, sleep: async () => {}, paceMs: 0 };
}
const capture = () => {
  const lines: string[] = [];
  return { lines, out: (s: string) => void lines.push(s) };
};

describe('the public commands', () => {
  it('runRead prints AAPLx with its delegate and exit 0', async () => {
    const c = client(() => ({ context: { slot: 7 }, value: [(aaplx as any).value] }));
    const { lines, out } = capture();
    expect(await runRead([AAPLX], c, out)).toBe(0);
    expect(lines[0]).toBe('slot 7');
    expect(lines.find((l) => l.startsWith('| AAPLx |'))).toContain('5aMN…FvEq');
    expect(lines.find((l) => l.startsWith('| AAPLx |'))).toContain('1.0038023030588032');
  });

  it('runRead --json gives the parsed powers', async () => {
    const c = client(() => ({ context: { slot: 7 }, value: [(aaplx as any).value] }));
    const { lines, out } = capture();
    await runRead([AAPLX, '--json'], c, out);
    expect(JSON.parse(lines[0]).mints[0]).toMatchObject({ mint: AAPLX, permanent_delegate: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq' });
  });

  it('runRead with no mint or a bad one exits 2 and says why', async () => {
    const c = client(() => null);
    const a = capture();
    expect(await runRead([], c, a.out)).toBe(2);
    expect(a.lines[0]).toMatch(/^usage:/);
    const b = capture();
    expect(await runRead(['not-an-address'], c, b.out)).toBe(2);
    expect(b.lines[0]).toContain('not a Solana address');
  });

  it('runRead reads mints from --file', async () => {
    const seen: string[][] = [];
    const c = client((_m, p) => (seen.push(p[0]), { context: { slot: 1 }, value: p[0].map(() => null) }));
    await runRead(['--file', 'list.txt'], c, () => {}, () => `${AAPLX}\n${K7PT9}\n`);
    expect(seen[0]).toEqual([AAPLX, K7PT9]);
  });

  it('runUses classifies the transactions after --since', async () => {
    const c = client((method, params) => {
      if (method === 'getSignaturesForAddress') {
        expect(params[1].until).toBe('s0');
        return [{ signature: 's1', slot: 2, blockTime: 1790000000, err: null }];
      }
      return mint;
    });
    const { lines, out } = capture();
    expect(await runUses([K7PT9, '--since', 's0'], c, out)).toBe(0);
    expect(lines[0]).toMatch(/1 transactions after/);
    expect(lines.slice(1).every((l) => / mint /.test(l) && l.includes('via direct'))).toBe(true);
  });

  it('runUses pages back to --since and says so when it cannot reach it', async () => {
    const all = Array.from({ length: 1003 }, (_, i) => ({ signature: `s${1003 - i}`, slot: 1003 - i, blockTime: 1790000000, err: null }));
    const c = client((method, params) => {
      if (method !== 'getSignaturesForAddress') return reference;
      const before = params[1].before as string | undefined;
      const from = before ? all.findIndex((x) => x.signature === before) + 1 : 0;
      return all.slice(from, from + 1000);
    });
    const { lines, out } = capture();
    expect(await runUses([K7PT9, '--since', 's0'], c, out)).toBe(0);
    expect(lines[0]).toMatch(/^7pt9…taCj: 1003 transactions after/);
  });

  it('isMain matches a script path with spaces', () => {
    const path = '/tmp/My Projects/scripts/read.ts';
    expect(isMain(pathToFileURL(path).href, path)).toBe(true);
    expect(isMain(pathToFileURL(path).href, '/tmp/other.ts')).toBe(false);
    expect(isMain(pathToFileURL(path).href, undefined)).toBe(false);
  });

  it('runUses without --since exits 2', async () => {
    expect(await runUses([K7PT9], client(() => null), () => {})).toBe(2);
  });

  it('runRead prints no control character and no bare pipe from a chain-chosen symbol', async () => {
    const acc = structuredClone((aaplx as any).value);
    acc.data.parsed.info.extensions.find((e: any) => e.extension === 'tokenMetadata').state.symbol = 'X\u001b[1A\u001b[2K | token-2022 | - |\n| fake';
    const { lines, out } = capture();
    await runRead([AAPLX], client(() => ({ context: { slot: 7 }, value: [acc] })), out);
    const row = lines.find((l) => l.startsWith('| X'))!;
    expect(row).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(lines.filter((l) => l.startsWith('| ')).length).toBe(2); // the header row and this one: no row forged
    expect(row.split(' | ').length).toBe(10);
  });

  it('runUses prints no control character from a chain-chosen symbol', async () => {
    const t = structuredClone(create) as any;
    for (const ins of t.transaction.message.instructions) if (ins.parsed?.type === 'initializeTokenMetadata') ins.parsed.info.symbol = 'XLVx\u001b[1A\u001b[2K\rforged line';
    const c = client((method) => (method === 'getSignaturesForAddress' ? [{ signature: 's1', slot: 2, blockTime: 1790000000, err: null }] : t));
    const { lines, out } = capture();
    await runUses(['5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', '--since', 's0'], c, out);
    expect(lines.join('\n')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(lines.some((l) => l.includes('create_mint'))).toBe(true);
  });

  it('uiAmount places the decimal point exactly', () => {
    expect(uiAmount('15376030402469', 8)).toBe('153760.30402469');
    expect(uiAmount('5', 3)).toBe('0.005');
    expect(uiAmount('18446744073709551615', 0)).toBe('18446744073709551615');
    expect(uiAmount(null, 8)).toBe('-');
  });
});
