import { describe, it, expect } from 'vitest';
import {
  candidatesFromDiscoveryRows, buildBackfillCommand, buildBackfillBucketsReminder, runOnboardDiscovery,
  type DiscoveryCandidateRow, type OnboardDiscoveryDeps,
} from '../collector/scripts/onboard-discovery.js';

/**
 * candidatesFromDiscoveryRows is the one pure piece of onboard-discovery.ts's
 * pipeline (read discovery_candidates -> filter -> write candidates JSON -> onboard-tokens.ts ->
 * npm run gen -> print backfill commands). This suite exercises ONLY the filter/shape transform;
 * it must never shell out to wrangler (the rest of the pipeline is exercised manually, same as onboard-tokens.ts's own live steps).
 */
describe('candidatesFromDiscoveryRows', () => {
  const rows: DiscoveryCandidateRow[] = [
    { address: '0xaaa1111111111111111111111111111111111aa', first_block: 100, last_block: 200, mint_count: 12, first_seen_at: '2026-09-10T00:00:00Z' },
    { address: '0xbbb2222222222222222222222222222222222bb', first_block: 300, last_block: 305, mint_count: 3, first_seen_at: '2026-09-11T00:00:00Z' }, // below threshold
    { address: '0xccc3333333333333333333333333333333333cc', first_block: 400, last_block: 500, mint_count: 25, first_seen_at: '2026-09-12T00:00:00Z' },
  ];

  it('filters to mint_count >= minMints — 3 rows, one below threshold, produce 2 candidates', () => {
    const candidates = candidatesFromDiscoveryRows(rows, 10);
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.address)).toEqual([
      '0xaaa1111111111111111111111111111111111aa',
      '0xccc3333333333333333333333333333333333cc',
    ]);
  });

  it('sourceUrl is the chain explorer address page, sourceClass is catalog, note carries first/last_block + mint_count', () => {
    const [candidate] = candidatesFromDiscoveryRows(rows, 10);
    expect(candidate.sourceUrl).toBe('https://robinhoodchain.blockscout.com/address/0xaaa1111111111111111111111111111111111aa');
    expect(candidate.sourceClass).toBe('catalog');
    expect(candidate.note).toContain('100-200');
    expect(candidate.note).toContain('mint_count=12');
    expect(candidate.chainId).toBe(4663);
  });

  it('every candidate meeting the threshold is present, none silently dropped', () => {
    const candidates = candidatesFromDiscoveryRows(rows, 20);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].address).toBe('0xccc3333333333333333333333333333333333cc');
  });

  it('an empty discovery_candidates read produces zero candidates, never an error', () => {
    expect(candidatesFromDiscoveryRows([], 10)).toEqual([]);
  });
});

/**
 * A prior version of this file hardcoded
 * `node collector/scripts/backfill-token-history.mjs` at its two Step-5 print sites — stale on
 * BOTH counts after that script's rename (wrong filename, AND `node` cannot run a
 * `.ts` file at all) — and nothing here caught it, because this suite only ever exercised
 * candidatesFromDiscoveryRows. buildBackfillCommand is the extracted, pure, exported piece of the
 * printed command construction; these tests are what would have caught that regression.
 */
describe('buildBackfillCommand', () => {
  it('produces a directly runnable `npx tsx ... .ts` command, never `node ... .mjs`', () => {
    const cmd = buildBackfillCommand(['0xabc', '0xdef'], 12345);
    expect(cmd).toBe('npx tsx collector/scripts/backfill-token-history.ts --addresses 0xabc,0xdef --to-block 12345');
  });

  it('falls back to a manual cursor-lookup instruction for --to-block when unresolved, but the invocation itself is still `npx tsx ... .ts`', () => {
    const cmd = buildBackfillCommand(['0xabc'], undefined);
    expect(cmd.startsWith('npx tsx collector/scripts/backfill-token-history.ts')).toBe(true);
    expect(cmd).toContain('--addresses 0xabc');
    expect(cmd).toContain('SELECT last_block FROM cursors');
  });
});

/**
 * Backfilled rows reach `events` but never
 * `events_buckets` on their own (backfill-token-history.ts writes no ingest_dirty markers, and the
 * backfilled blocks sit below the live cursor). onboard-discovery.ts now prints a mandatory
 * reminder to re-run backfill-buckets.ts, right after the backfill command itself — this pins that
 * reminder's exact content so a future edit can't silently drop it (the same regression class
 * buildBackfillCommand's own tests exist to catch, see the buildBackfillCommand comment above).
 */
describe('buildBackfillBucketsReminder', () => {
  it('names the exact follow-up command and explains why skipping it publishes a wrong (not stale) fact', () => {
    const reminder = buildBackfillBucketsReminder();
    expect(reminder).toContain('npx tsx collector/scripts/backfill-buckets.ts');
    expect(reminder).toContain('events_buckets');
    expect(reminder).toContain('FRESH events dump');
    expect(reminder).toContain("ledger_coverage='complete'");
    expect(reminder).toContain('does not reconcile');
  });
});

/**
 * A discovery candidate is only "a contract that emitted Transfer(0x0, treasury) logs", which
 * any deployer can forge. The run stops after writing the candidates file and printing what the
 * operator needs to judge each address; only addresses named in --confirm are handed on to
 * onboard-tokens.ts, as --official. Every external effect (D1 read, on-chain reads, child
 * processes) is injected here: nothing touches the network.
 */
describe('runOnboardDiscovery (confirmation gate)', () => {
  const A = '0xaaa1111111111111111111111111111111111aaa';
  const B = '0xbbb2222222222222222222222222222222222bbb';
  const OFFICIAL_NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
  const rows: DiscoveryCandidateRow[] = [
    { address: A, first_block: 100, last_block: 200, mint_count: 12, first_seen_at: '2026-09-10T00:00:00Z' },
    { address: B, first_block: 300, last_block: 400, mint_count: 40, first_seen_at: '2026-09-11T00:00:00Z' },
  ];
  const onChain: Record<string, { name: string; symbol: string }> = {
    [A]: { name: 'SPDR Gold Shares • Robinhood Token', symbol: 'GLD' },
    [B]: { name: 'NVIDIA • Robinhood Token\u001b[2K', symbol: 'NVDA' },
  };

  function deps() {
    const calls = { onboard: [] as string[][], gen: 0, cursor: 0, written: [] as string[] };
    let out = '';
    const d: OnboardDiscoveryDeps = {
      readDiscoveryRows: () => rows,
      readFacts: async (address) => ({
        address: address as `0x${string}`, ...onChain[address.toLowerCase()], decimals: 18, totalSupply: '1', bytecodeHash: '0x00', asOfBlock: '1',
      }),
      registry: [{ ticker: 'NVDA', name: 'NVIDIA • Robinhood Token', address: OFFICIAL_NVDA, chain_id: 4663 }],
      impostors: [{ ticker: 'NVDA', name: 'NVDA', address: '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3', classification: 'impostor' }],
      writeCandidatesFile: (json) => { calls.written.push(json); return '/tmp/x/candidates.json'; },
      runOnboardTokens: (argv) => { calls.onboard.push(argv); },
      runGen: () => { calls.gen += 1; },
      readCursor: () => { calls.cursor += 1; return 999; },
      out: (s) => { out += s; },
    };
    return { d, calls, output: () => out };
  }

  it('without --confirm: writes the candidates file, prints the review, and onboards nothing', async () => {
    const { d, calls, output } = deps();
    await runOnboardDiscovery(['--min-mints', '10'], d);
    expect(calls.written).toHaveLength(1);
    expect(calls.onboard).toEqual([]);
    expect(calls.gen).toBe(0);
    const text = output();
    expect(text).toContain(A);
    expect(text).toContain('"SPDR Gold Shares • Robinhood Token"');
    expect(text).toContain('"GLD"');
    expect(text).toContain('mint_count=40');
    expect(text).toMatch(/NVDA.*official ticker/);
    expect(text).toMatch(/known impostor/);
    expect(text).toContain('--confirm');
    // the name's escape sequence is shown escaped, never sent raw to the terminal
    expect(text).not.toContain('\u001b');
  });

  it('with --confirm: only the confirmed address is passed on, as --official', async () => {
    const { d, calls } = deps();
    await runOnboardDiscovery(['--confirm', A], d);
    expect(calls.onboard).toHaveLength(1);
    const argv = calls.onboard[0];
    expect(argv[argv.indexOf('--official') + 1]).toBe(A);
    expect(argv).not.toContain(B);
    const written = JSON.parse(calls.written[0]) as { candidates: { address: string }[] };
    expect(written.candidates.map((c) => c.address)).toEqual([A]);
    expect(calls.gen).toBe(1);
  });

  it('--allow-collision is passed through per address, only for confirmed addresses', async () => {
    const { d, calls } = deps();
    await runOnboardDiscovery(['--confirm', B, '--allow-collision', B], d);
    const argv = calls.onboard[0];
    expect(argv[argv.indexOf('--allow-collision') + 1]).toBe(B);
    await expect(runOnboardDiscovery(['--confirm', A, '--allow-collision', B], deps().d)).rejects.toThrow(/--allow-collision/);
  });

  it('refuses a --confirm address that is not a current candidate, onboarding nothing', async () => {
    const { d, calls } = deps();
    await expect(runOnboardDiscovery(['--confirm', '0xccc3333333333333333333333333333333333ccc'], d)).rejects.toThrow(/not a discovery candidate/);
    expect(calls.onboard).toEqual([]);
  });

  it('--dry-run with --confirm still onboards nothing', async () => {
    const { d, calls } = deps();
    await runOnboardDiscovery(['--confirm', A, '--dry-run'], d);
    expect(calls.onboard).toEqual([]);
    expect(calls.gen).toBe(0);
  });
});
