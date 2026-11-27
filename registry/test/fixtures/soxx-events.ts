import type { MultiplierEvent } from '../../src/multiplier-verdict.js';

/** SOXX's five multiplier events around its 3:1 split, as HyperSync returned them on 2026-11-09
 * (.superpowers/findings/2026-11-04-soxx-split-early.md). */
export const SOXX = '0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38';
const base = { chain_id: 4663, token: SOXX, underlying: 'SOXX', kind: 'scheduled' as const };
export const SOXX_EVENTS: MultiplierEvent[] = [
  { ...base, block: 105928538, log_index: 18, block_time: 1793798191, tx_hash: '0x9120b4256309caa0ba67b4496e53cd6c08ea4168450d952525f85c79c4d2620f', old: '1000450838210425960', new: '3001352514631277879', effective_at: 1793802600 },
  { ...base, block: 106055512, log_index: 22, block_time: 1793811324, tx_hash: '0xf23eaafc8e312687c269c2f143303c0cf96ee5c3ae7eef45c3ce364eb80a232e', old: '3001352514631277879', new: '1000450838210425960', effective_at: 1793813520 },
  { ...base, block: 106372093, log_index: 9, block_time: 1793844038, tx_hash: '0xd7244f0392fc91fae18a5cb5509a1fac75d01d054e4476e5dab805bedd43d1fc', old: '1000450838210425960', new: '3001352514631277880', effective_at: 1793889000 },
  { ...base, block: 106764982, log_index: 2, block_time: 1793884541, tx_hash: '0x5fa63996a84cfe4de8f95c2e28d3b664238e267a4764bbe86451c0bc5e9e3d2f', old: '1000450838210425960', new: '1000450838210425960', effective_at: 1793889000 },
  { ...base, block: 106765009, log_index: 4, block_time: 1793884544, tx_hash: '0x098f024e7aabc7674d5823108d3103bc61cdbaad8a25c0613d1ec273a8787b18', old: '1000450838210425960', new: '3001352514631277880', effective_at: 1793889000 },
];
