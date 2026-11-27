import { describe, it, expect } from 'vitest';
import { keepAndClassify } from '../collector/scripts/backfill-treasury-flows.js';
import { REGISTRY } from '../collector/src/registry.gen.js';
import type { RawLog } from '../collector/scripts/backfill-token-history.js';

const T = '0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const topic = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const ZERO = '0x' + '0'.repeat(40);
const TOKEN = REGISTRY.find((r) => r.emission === 'treasury')!.address;
const USER = '0x00000000000000000000000000000000000000aa';

function log(address: string, from: string, to: string, index: number, tx = '0xtx'): RawLog {
  return { address, blockHash: '0xb', blockNumber: '0x10', data: '0x' + (1000).toString(16), logIndex: '0x' + index.toString(16), topics: [TRANSFER, topic(from), topic(to)], transactionHash: tx };
}

describe('backfill-treasury-flows keepAndClassify', () => {
  it('the new treasury is a known platform treasury, so its outflow is an issue and its inflow a redeem', () => {
    const kept = keepAndClassify([log(TOKEN, T, USER, 1), log(TOKEN, USER, T, 2)]);
    expect(kept.map((k) => k.kind)).toEqual(['issue', 'redeem']);
    expect(kept.every((k) => k.token === TOKEN)).toBe(true);
  });

  it('drops mints and burns (already ingested), contracts outside the registry, and duplicates from the two queries', () => {
    const kept = keepAndClassify([
      log(TOKEN, ZERO, T, 1),
      log(TOKEN, T, ZERO, 2),
      log('0x00000000000000000000000000000000000000ff', T, USER, 3),
      log(TOKEN, T, T, 4),
      log(TOKEN, T, T, 4),
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.kind).toBe('issue');
  });
});
