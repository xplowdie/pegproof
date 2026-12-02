/**
 * How a stored use reads back: the columns and the row → KeyUse mapping, shared by the Worker's store
 * and the api's sol-read.ts (which may not import the store: it carries the 2,004-mint list).
 */
import type { KeyUse } from './types.js';

export const USE_COLUMNS = 'signature, key, kind, mint, listed, amount, from_addr, from_owner, to_addr, new_authority, detail, via, failed, slot, block_time';

export interface UseRow {
  signature: string;
  key: string;
  kind: string;
  mint: string;
  listed: number;
  amount: string | null;
  from_addr: string | null;
  from_owner: string | null;
  to_addr: string | null;
  new_authority: string | null;
  detail: string | null;
  via: string;
  failed: number;
  slot: number;
  block_time: number | null;
}

export const rowToUse = (r: UseRow): KeyUse => ({
  signature: r.signature,
  slot: r.slot,
  block_time: r.block_time,
  key: r.key,
  kind: r.kind as KeyUse['kind'],
  mint: r.mint === '' ? null : r.mint,
  listed: r.listed === 1,
  amount: r.amount,
  from: r.from_addr,
  from_owner: r.from_owner,
  to: r.to_addr,
  new_authority: r.new_authority,
  detail: r.detail,
  via: r.via,
  failed: r.failed === 1,
});
