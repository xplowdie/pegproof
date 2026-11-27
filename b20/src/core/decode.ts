import { decodeEventLog } from 'viem';
import { EVENT_BY_TOPIC } from './abi.js';
import type { ArgValue, B20EventName, DecodedLog, RawLog } from './types.js';

const typesOf = new WeakMap<object, Map<string, string>>();

/** JSON-safe by ABI type: integers as decimal strings, addresses and bytes lowercase, free text untouched. */
function normalize(v: unknown, type: string): ArgValue {
  if (Array.isArray(v)) return v.map((x) => normalize(x, type.replace(/\[\d*\]$/, '')) as string);
  if (typeof v === 'bigint' || typeof v === 'number') return v.toString();
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && (type.startsWith('address') || type.startsWith('bytes'))) return v.toLowerCase();
  return String(v);
}

/** The decoded log, or null for a topic0 no known event has, or data that does not fit it. */
export function decodeLog(log: RawLog): DecodedLog | null {
  const topic0 = log.topics[0]?.toLowerCase();
  const event = topic0 ? EVENT_BY_TOPIC.get(topic0) : undefined;
  if (!event) return null;
  let decoded: { args?: unknown };
  try {
    decoded = decodeEventLog({ abi: [event], data: log.data as `0x${string}`, topics: log.topics as [`0x${string}`, ...`0x${string}`[]], strict: true });
  } catch {
    return null;
  }
  const args: Record<string, ArgValue> = {};
  let types = typesOf.get(event);
  if (!types) typesOf.set(event, (types = new Map(event.inputs.map((i) => [i.name ?? '', i.type]))));
  for (const [k, v] of Object.entries((decoded.args ?? {}) as Record<string, unknown>)) args[k] = normalize(v, types.get(k) ?? '');
  // The first supply-manager implementation's Created had no mintId; both read as one event.
  if (event.name === 'Created' && args.mintId === undefined) args.mintId = '';
  return {
    block: log.block,
    blockTime: log.blockTime,
    txHash: log.txHash.toLowerCase(),
    logIndex: log.logIndex,
    address: log.address.toLowerCase(),
    event: event.name as B20EventName,
    args,
    txFrom: log.txFrom?.toLowerCase() ?? null,
    txTo: log.txTo?.toLowerCase() ?? null,
  };
}

/** A page's logs decoded, and per address how many matched no known event (no check uses those). */
export function decodeAll(raws: readonly RawLog[]): { decoded: DecodedLog[]; undecoded: Map<string, number> } {
  const decoded: DecodedLog[] = [];
  const undecoded = new Map<string, number>();
  for (const r of raws) {
    const d = decodeLog(r);
    if (d) decoded.push(d);
    else undecoded.set(r.address, (undecoded.get(r.address) ?? 0) + 1);
  }
  return { decoded, undecoded };
}

/** Adds per-address counts into `into`. */
export function addCounts(into: Map<string, number>, from: ReadonlyMap<string, number>): void {
  from.forEach((n, a) => into.set(a, (into.get(a) ?? 0) + n));
}
