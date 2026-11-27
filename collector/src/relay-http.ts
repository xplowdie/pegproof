/**
 * HTTP helpers shared by the relay routes (`/__ingest*` in index.ts, `/__backfill*` in
 * history-backfill.ts): the JSON response shape and the checks every untrusted relay-posted log
 * passes before anything is written.
 */
import type { RawLog } from './ingest.js';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// `data`/`logIndex` must be BigInt-parseable hex, not just `string`: writeChunk (ingest.ts) runs
// `BigInt(...)` on both, and a SyntaxError on e.g. `data: "not-hex"` would escape this fetch handler.
const HEX_STRING = /^0x[0-9a-fA-F]+$/;

/** Structural and content check for one untrusted POST-body log against `RawLog`: every field present
 * with the right type, `data`/`logIndex` valid hex (so `BigInt(...)` in `writeChunk` cannot throw), and
 * `topics.length >= 3` (a Transfer log has `[eventSig, fromTopic, toTopic]`; fewer would crash
 * `topicToAddress(log.topics[1]/[2])`). Range-checking `blockNumber` is a separate caller-side step. */
export function isValidRawLogShape(x: unknown): x is RawLog {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.address === 'string' &&
    typeof o.blockHash === 'string' &&
    typeof o.blockNumber === 'string' &&
    typeof o.data === 'string' &&
    HEX_STRING.test(o.data) &&
    typeof o.logIndex === 'string' &&
    HEX_STRING.test(o.logIndex) &&
    Array.isArray(o.topics) &&
    o.topics.length >= 3 &&
    o.topics.every((t) => typeof t === 'string') &&
    typeof o.transactionHash === 'string'
  );
}

/** The block number of a log already passing isValidRawLogShape if it lies in [fromBlock, toBlock],
 * else null. */
export function blockInRange(log: RawLog, fromBlock: bigint, toBlock: bigint): bigint | null {
  let blockNumber: bigint;
  try {
    blockNumber = BigInt(log.blockNumber);
  } catch {
    return null;
  }
  return blockNumber >= fromBlock && blockNumber <= toBlock ? blockNumber : null;
}
