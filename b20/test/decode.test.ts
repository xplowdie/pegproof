import { describe, it, expect } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbiItem } from 'viem';
import { TOPIC, CREATED_V1_TOPIC, ROLE_IDS } from '../src/core/abi.js';
import { decodeLog } from '../src/core/decode.js';
import type { RawLog } from '../src/core/types.js';
import { toRawLogs } from '../src/hypersync.js';
import fixture from './fixtures/hypersync-sample.json' with { type: 'json' };

const ZERO = '0x0000000000000000000000000000000000000000';
const TOKEN = '0xb20000000000000000000078ee7ce2fe4908108c';

function fixtureLogs(): RawLog[] {
  return toRawLogs((fixture as any).data);
}

function raw(topics: readonly string[], data: string, address = TOKEN): RawLog {
  return { block: 1, blockTime: 2, txHash: '0x' + '11'.repeat(32), logIndex: 0, address, topics, data, txFrom: null, txTo: null };
}

function noBigintOrFloat(v: unknown): boolean {
  if (typeof v === 'bigint') return false;
  if (typeof v === 'number') return false;
  if (Array.isArray(v)) return v.every(noBigintOrFloat);
  return true;
}

describe('B20 event decoding', () => {
  it('topic hashes match the well-known ones', () => {
    expect(TOPIC.Transfer).toBe('0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
    expect(TOPIC.RoleGranted).toBe('0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d');
    expect(TOPIC.RoleRevoked).toBe('0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b');
    expect(CREATED_V1_TOPIC.startsWith('0x822b3073')).toBe(true);
  });

  it('role ids are keccak256 of their names, the default admin is zero', () => {
    expect(ROLE_IDS.DEFAULT_ADMIN_ROLE).toBe('0x' + '00'.repeat(32));
    expect(ROLE_IDS.MINT_ROLE).toBe('0x154c00819833dac601ee5ddded6fda79d9d8b506b911b3dbd54cdb95fe6c3686');
    expect(ROLE_IDS.OPERATOR_ROLE).toBe('0x97667070c54ef182b0f5858b034beac1b6f3089aa2d3188bb1e8929f4fa9b929');
  });

  it('decodes every event in the fixture', () => {
    const logs = fixtureLogs();
    expect(logs.length).toBe(30);
    for (const log of logs) {
      const d = decodeLog(log);
      expect(d, `${log.topics[0]} at ${log.txHash}`).not.toBeNull();
      for (const [k, v] of Object.entries(d!.args)) expect(noBigintOrFloat(v), `${d!.event}.${k}`).toBe(true);
      expect(d!.address).toBe(d!.address.toLowerCase());
    }
  });

  it("the supply manager's v1 Created (no mintId) decodes as Created with an empty mintId", () => {
    const v1 = fixtureLogs().find((l) => l.topics[0] === CREATED_V1_TOPIC);
    expect(v1).toBeDefined();
    const d = decodeLog(v1!)!;
    expect(d.event).toBe('Created');
    expect(d.args.mintId).toBe('');
    expect(typeof d.args.amount).toBe('string');
  });

  it('a mint is Transfer from the zero address', () => {
    const event = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 amount)');
    const to = '0x00000000000000000000000000000000000abcde';
    const topics = encodeEventTopics({ abi: [event], eventName: 'Transfer', args: { from: ZERO, to } });
    const data = encodeAbiParameters([{ type: 'uint256' }], [1234500000000n]);
    const d = decodeLog(raw(topics as string[], data))!;
    expect(d.event).toBe('Transfer');
    expect(d.args).toEqual({ from: ZERO, to, amount: '1234500000000' });
  });

  it('UIMultiplierUpdated keeps WAD precision', () => {
    const event = parseAbiItem('event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)');
    const topics = encodeEventTopics({ abi: [event], eventName: 'UIMultiplierUpdated' });
    const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [10n ** 18n, 1558821201905386994n, 1790000000n]);
    const d = decodeLog(raw(topics as string[], data))!;
    expect(d.event).toBe('UIMultiplierUpdated');
    expect(d.args).toEqual({ oldMultiplier: '1000000000000000000', newMultiplier: '1558821201905386994', effectiveAtTimestamp: '1790000000' });
  });

  it('free-text strings keep their case; only addresses and bytes are lowercased', () => {
    const event = parseAbiItem('event Announcement(address indexed caller, string id, string description, string uri)');
    const caller = getAddress('0x00000000000000000000000000000000000abcde');
    const topics = encodeEventTopics({ abi: [event], eventName: 'Announcement', args: { caller } });
    const data = encodeAbiParameters([{ type: 'string' }, { type: 'string' }, { type: 'string' }], ['0xAB-Split', 'Cash Dividend', '0xDeadBeefURI']);
    const d = decodeLog(raw(topics as string[], data))!;
    expect(d.args).toEqual({ caller: caller.toLowerCase(), id: '0xAB-Split', description: 'Cash Dividend', uri: '0xDeadBeefURI' });
  });

  it('an unknown topic decodes to null', () => {
    expect(decodeLog(raw(['0x' + 'ab'.repeat(32)], '0x'))).toBeNull();
  });

  it('data that does not fit the event decodes to null', () => {
    expect(decodeLog(raw([TOPIC.Transfer], '0x1234'))).toBeNull();
  });
});
