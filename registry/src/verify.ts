import { createPublicClient, http, keccak256, parseAbi, type PublicClient } from 'viem';
import { RH_RPC } from './chains.js';
import type { Address, OnchainFacts } from './types.js';

const erc20 = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
]);

export async function verifyToken(client: PublicClient, address: Address): Promise<OnchainFacts> {
  const [code, block] = await Promise.all([client.getCode({ address }), client.getBlockNumber()]);
  if (!code || code === '0x') throw new Error(`no contract code at ${address}`);
  const [name, symbol, decimals, totalSupply] = await Promise.all([
    client.readContract({ address, abi: erc20, functionName: 'name' }),
    client.readContract({ address, abi: erc20, functionName: 'symbol' }),
    client.readContract({ address, abi: erc20, functionName: 'decimals' }),
    client.readContract({ address, abi: erc20, functionName: 'totalSupply' }),
  ]);
  return {
    address, name, symbol, decimals: Number(decimals),
    totalSupply: totalSupply.toString(), bytecodeHash: keccak256(code), asOfBlock: block.toString(),
  };
}

/** A live on-chain reader for `verifyToken` over `rpcUrl` (default: Robinhood Chain). Lives here so
 * callers outside registry/ (collector/scripts) do not create a viem client from their own viem copy. */
export function rpcFactsReader(rpcUrl: string = RH_RPC): (address: Address) => Promise<OnchainFacts> {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 20_000 }) });
  return (address) => verifyToken(client, address);
}
