import { describe, it, expect } from 'vitest';
import { crossCheck, CROSS_CHECK_SLACK_S, type SnapshotStep } from '../src/cross-check.js';
import type { EffectiveChange } from '../../registry/src/multiplier-verdict.js';

const T = '0xaa';
const change = (effective_at: number, token = T, to = '2'): EffectiveChange => ({
  chain_id: 4663, token, underlying: 'AAA', from: '1', to, effective_at, txs: [], pending: false,
});
const step = (from_time: number, to_time: number, token = T): SnapshotStep => ({ token, from_time, to_time, from: '1', to: '2' });

describe('crossCheck', () => {
  it('a snapshot step with no change between the two snapshots is unexplained', () => {
    expect(crossCheck([], [step(1000, 4600)]).unexplained).toEqual([step(1000, 4600)]);
  });

  it('a change between the two snapshots explains the step', () => {
    expect(crossCheck([change(2000)], [step(1000, 4600)]).unexplained).toEqual([]);
  });

  it("another token's change explains nothing", () => {
    expect(crossCheck([change(2000, '0xbb')], [step(1000, 4600)]).unexplained).toHaveLength(1);
  });

  it('a change to another value does not explain the step', () => {
    expect(crossCheck([change(2000, T, '3')], [step(1000, 4600)]).unexplained).toHaveLength(1);
  });

  it('the slack covers the collector reading a finalized block up to an hour old', () => {
    expect(CROSS_CHECK_SLACK_S).toBe(3600);
  });

  it('a change just before the earlier snapshot still counts (snapshot times are read times)', () => {
    expect(crossCheck([change(1000 - CROSS_CHECK_SLACK_S + 1)], [step(1000, 4600)]).unexplained).toEqual([]);
    expect(crossCheck([change(1000 - CROSS_CHECK_SLACK_S - 1)], [step(1000, 4600)]).unexplained).toHaveLength(1);
  });

  it('counts the steps and the changes it compared', () => {
    expect(crossCheck([change(2000), change(9000)], [step(1000, 4600)])).toMatchObject({ steps: 1, changes: 2 });
  });
});
