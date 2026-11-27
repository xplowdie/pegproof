export const RH_CHAIN_ID = 4663;
export const ARB_CHAIN_ID = 42161;
export const RH_RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const ARB_RPC = 'https://arb1.arbitrum.io/rpc';
/** Our Multicall3 deployment on Robinhood Chain. null = deploy blocked; use viem batch transport. */
export const RH_MULTICALL3: `0x${string}` | null = null; // replace with deployed address, or leave null if blocked
/** Canonical Multicall3, pre-deployed on Arbitrum One (verified absent on RH chain 2026-09-01). */
export const ARB_MULTICALL3 = '0xcA11bde96ACb173BB3F0AA70dC13f45C567cd3E2' as const;

/** Chain table shared by tests and local tooling; blocksPerDay is the observed block rate. */
export const CHAINS = {
  rh:  { id: RH_CHAIN_ID,  name: 'robinhood-chain', rpc: RH_RPC,  blocksPerDay: 855_000 },
  arb: { id: ARB_CHAIN_ID, name: 'arbitrum-one',    rpc: ARB_RPC, blocksPerDay: 345_600 },
} as const;
export type ChainKey = keyof typeof CHAINS;

/** Converts a span in days to a block count on the given chain. */
export function daysToBlocks(key: ChainKey, days: number): bigint {
  return BigInt(Math.round(CHAINS[key].blocksPerDay * days));
}
