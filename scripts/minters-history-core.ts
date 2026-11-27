/** The pure part of the Minters history pass: which (token, recipient) pairs fall outside the
 * emission set, and the file it writes. */
import { mintOutsideEmission, mintsCheckable } from '../collector/src/emission-set.js';
import type { MintersHistory } from '../api/src/minters-history.js';

export interface RegistryLike {
  address: string;
  ticker: string;
  emission: string;
  treasuries: readonly string[];
}

export function classifyMintGroups(
  groups: readonly { token: string; to: string; mints: number }[],
  registry: readonly RegistryLike[]
): { outsidePairs: { token: string; to: string }[]; noSet: string[] } {
  const byAddress = new Map(registry.map((r) => [r.address.toLowerCase(), r]));
  const outsidePairs: { token: string; to: string }[] = [];
  for (const g of groups) {
    const r = byAddress.get(g.token.toLowerCase());
    if (r && mintOutsideEmission(g.to, r) === true) outsidePairs.push({ token: g.token.toLowerCase(), to: g.to.toLowerCase() });
  }
  const noSet = registry.filter((r) => !mintsCheckable(r.emission)).map((r) => r.address.toLowerCase()).sort();
  return { outsidePairs, noSet };
}

export function buildMintersHistory(i: {
  throughBlock: number;
  throughTime: string;
  readAt: string;
  registry: readonly RegistryLike[];
  outside: MintersHistory['outside'];
}): MintersHistory {
  return {
    through_block: i.throughBlock,
    through_time: i.throughTime,
    read_at: i.readAt,
    tokens: i.registry.map((r) => r.address.toLowerCase()).sort(),
    no_emission_set: i.registry.filter((r) => !mintsCheckable(r.emission)).map((r) => r.address.toLowerCase()).sort(),
    outside: [...i.outside].sort((a, b) => a.block - b.block || a.log_index - b.log_index),
  };
}
