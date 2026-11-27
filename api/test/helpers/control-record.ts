import type { ControlRecordJson } from '../../src/reads.js';

export const ref = (block: number, time: string, tx = '0x' + block.toString(16).padStart(64, '0')) => ({ block, time, tx });
export const acct = (i: number) => '0x' + i.toString(16).padStart(40, '0');
export const NEW_CONTRACT = '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8';

/** Robinhood's record as read on 2026-11-18 (the collector's ControlRecordJson). */
export const RECORD: ControlRecordJson = {
  registry: '0xe10b6f6b275de231345c20d14ab812db62151b00',
  since_block: 7_662,
  read_through_block: 117_602_293,
  read_at: '2026-11-18T19:50:00.000Z',
  complete: true,
  blocked: {
    events: 247,
    addresses: 178,
    unblocked: 3,
    still_blocked: Array.from({ length: 175 }, (_, i) => ({ account: acct(i + 4), at: ref(43_543 + i, '2026-06-08T20:01:33.000Z') })),
    still_blocked_count: 175,
    last: ref(104_000_000, '2026-11-02T21:03:00.000Z'),
    days: [
      { day: '2026-11-02', blocked: 1, unblocked: 0, txs: ['0x' + 'a'.repeat(64)], more: 0 },
      { day: '2026-06-08', blocked: 246, unblocked: 3, txs: Array.from({ length: 10 }, (_, i) => '0x' + String(i).repeat(64)), more: 236 },
    ],
  },
  paused: { count: 1, uses: [{ paused: ref(611_101, '2026-06-30T17:01:41.000Z'), unpaused: ref(611_243, '2026-06-30T17:02:50.000Z') }] },
  code: { changes: 0, implementation: '0xb35490d6f9163de4f80d88dc75c3516eb64c5ae2', last_change: null },
  roles: {
    granted: 20,
    revoked: 3,
    changes: [
      { role: 'BURNER_ROLE', account: NEW_CONTRACT, granted: true, at: ref(111_198_347, '2026-11-10T21:33:00.000Z') },
      { role: 'MINTER_ROLE', account: NEW_CONTRACT, granted: true, at: ref(111_198_217, '2026-11-10T21:32:00.000Z') },
      { role: 'PAUSER_ROLE', account: acct(900), granted: true, at: ref(7_662, '2026-05-21T22:16:00.000Z') },
    ],
  },
  burns: { total: 119_209, from_own: 119_209, since_block: 144_211, through_block: 117_605_342, counted_on: '2026-11-18', counted_at: '2026-11-18T19:40:00.000Z', other_accounts: [] },
};
