import { describe, it, expect } from 'vitest';
import { renderSummary, RESERVES_LINE, type SummaryRow } from '../src/core/summary.js';

const checks = (o: Partial<Record<string, unknown>> = {}) => ({
  supply: { status: 'match', minted: '100', burned: '0', net: '100', total_supply: '100', diff: '0', at_block: 10 },
  mint_path: { mints: 3, with_created: 3, without_created: [] },
  allowance: {
    callers: [{ caller: '0x06fb2c28169d9f82d32339bc652b66558fababa8', amount: '1550000000000', interval_s: 86400, max_per_window: '3100000000000', configured_block: 5, configured_tx: '0x1', removed: false, observed_max_window: '2000000000000', created_count: 3 }],
    history: [],
  },
  roles: { token: { holders: { MINT_ROLE: ['0xd1ca4dacdf3231011d175351f1f02d15c7c5664c'] }, changes: [] }, supply_manager: { holders: {}, changes: [] } },
  multiplier: { current: '1000000000000000000', pending: null, updates: [{ block: 9, tx_hash: '0x2', kind: 'instant', old: null, new: '1001000000000000000', effective_at: 1, announcement: null }] },
  admin: [{ block: 8, tx_hash: '0x3', event: 'Paused', args: {} }],
  ...o,
});

const ROWS: SummaryRow[] = [
  { symbol: 'PMc', address: '0xb2000000000000000000000000000000000000aa', aave: false, decimals: 8, checks: checks() as SummaryRow['checks'] },
  { symbol: 'AAPLc', address: '0xb200000000000000000000c2e324d24d7eecd1fb', aave: true, decimals: 8, checks: checks() as SummaryRow['checks'] },
];

describe('gate summary', () => {
  it('the summary puts the Aave tokens first', () => {
    const md = renderSummary(ROWS, 53_851_397, '2026-11-06T12:00:00Z');
    expect(md.indexOf('AAPLc')).toBeLessThan(md.indexOf('PMc'));
    expect(md).toContain('53,851,397');
  });

  it('the summary prints the reserves line and no verdict word', () => {
    const md = renderSummary(ROWS, 1, '2026-11-06T12:00:00Z');
    expect(md.trimEnd().endsWith(RESERVES_LINE)).toBe(true);
    expect(RESERVES_LINE).toBe("On-chain issuance facts only; pegproof does not see the shares held by the custodian.");
    expect(md).not.toMatch(/\b(safe|unsafe|risky|scam|fraud|score)\b/i);
  });

  it('allowance cells show amount, interval and max per window, never a comparison', () => {
    const md = renderSummary(ROWS, 1, '2026-11-06T12:00:00Z');
    expect(md).toContain('15,500 / 24 h, up to 31,000 per 24 h');
    expect(md).not.toMatch(/>|exceeds|violation/i);
  });

  it('counts updates without an announcement and states each check in plain figures', () => {
    const md = renderSummary(ROWS, 1, '2026-11-06T12:00:00Z');
    const aapl = md.split('\n').find((l) => l.includes('AAPLc'))!;
    expect(aapl).toContain('match (diff 0)');
    expect(aapl).toContain('0 of 3');
    expect(aapl).toContain('1 of 1');
  });
});
