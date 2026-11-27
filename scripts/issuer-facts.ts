/**
 * The issuer facts pass for Ondo and xStocks: for every token on their published lists (the dated
 * copies in api/src/issuer-lists.gen.ts), totalSupply() on Ethereum and BNB Chain at one block per
 * chain through Multicall3, and who can mint, read on one sample token. Writes
 * curated/issuer-facts/{ondo,xstocks}.json. Read-only, public RPCs: a failed call is retried once,
 * then the pass stops (feedback: no RPC spam).
 *   npx tsx scripts/issuer-facts.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, parseAbi, toHex, type Address, type PublicClient } from 'viem';
import { listedTokens } from '../api/src/issuer-lists.js';
import { ondoFacts, xstocksFacts, type ChainRead, type OndoProbe, type XStocksProbe } from './issuer-facts-core.js';

const RPC: Record<number, string> = { 1: 'https://ethereum-rpc.publicnode.com', 56: 'https://bsc-rpc.publicnode.com' };
/** Ondo's documented GMTokenManager per chain (docs.ondo.finance/addresses, read 2026-11-09). */
const GM_TOKEN_MANAGER: Record<number, Address> = {
  1: '0x2c158BC456e027b2AfFCCadF1BDBD9f5fC4c5C8c',
  56: '0x91f8Aff3738825e8eB16FC6f6b1A7A4647bDB299',
};
const MINTER_ROLE = keccak256(toHex('MINTER_ROLE'));
/** Multicall3, deployed at the same address on Ethereum and BNB Chain. */
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const ERC20 = parseAbi(['function totalSupply() view returns (uint256)']);
const ROLES = parseAbi(['function hasRole(bytes32 role, address account) view returns (bool)']);
const BACKED = parseAbi(['function minter() view returns (address)', 'function multiplierUpdater() view returns (address)']);

const out = (rel: string) => fileURLToPath(new URL(rel, import.meta.url).href);
const clients = new Map<number, PublicClient>();
const client = (chain: number): PublicClient => {
  if (!clients.has(chain)) clients.set(chain, createPublicClient({ transport: http(RPC[chain], { timeout: 30_000, retryCount: 0 }) }) as PublicClient);
  return clients.get(chain)!;
};

async function once<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    console.warn(`${what}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}; retrying once`);
    await new Promise((r) => setTimeout(r, 2000));
    return f();
  }
}

async function supplyRead(issuer: 'ondo' | 'xstocks', chain: number): Promise<ChainRead> {
  const tokens = listedTokens().filter((t) => t.issuer === issuer && t.chain_ids.includes(chain));
  const c = client(chain);
  const block = await once(`${issuer} ${chain} block`, () => c.getBlockNumber());
  const results = await once(`${issuer} ${chain} totalSupply`, () =>
    c.multicall({ contracts: tokens.map((t) => ({ address: t.address as Address, abi: ERC20, functionName: 'totalSupply' as const })), allowFailure: true, blockNumber: block, batchSize: 18_000, multicallAddress: MULTICALL3 })
  );
  const withSupply = results.filter((r) => r.status === 'success' && (r.result as bigint) > 0n).length;
  console.log(`${issuer} chain ${chain}: ${tokens.length} listed, ${withSupply} with supply at block ${block}`);
  return { chain_id: chain, listed: tokens.length, with_supply: withSupply, block: Number(block) };
}

const sampleOf = (issuer: 'ondo' | 'xstocks', symbol: string) => listedTokens().find((t) => t.issuer === issuer && t.symbol === symbol);

async function ondoProbe(): Promise<OndoProbe> {
  const tsla = sampleOf('ondo', 'TSLAon');
  const managerIsMinter: OndoProbe['managerIsMinter'] = [];
  for (const chain of [1, 56]) {
    let holds: boolean | null = null;
    if (tsla && tsla.chain_ids.includes(chain)) {
      try {
        holds = await once(`ondo ${chain} hasRole`, () => client(chain).readContract({ address: tsla.address as Address, abi: ROLES, functionName: 'hasRole', args: [MINTER_ROLE, GM_TOKEN_MANAGER[chain]!] }));
      } catch (e) {
        console.warn(`ondo ${chain} hasRole failed twice: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
      }
    }
    managerIsMinter.push({ chain_id: chain, manager: GM_TOKEN_MANAGER[chain]!, holds });
  }
  return { sample: 'TSLAon', managerIsMinter };
}

async function xstocksProbe(): Promise<XStocksProbe> {
  const tsla = sampleOf('xstocks', 'TSLAx');
  if (!tsla) throw new Error('TSLAx is not on the copied xStocks list');
  const roles: XStocksProbe['roles'] = [];
  for (const chain of [1, 56]) {
    const read = async (fn: 'minter' | 'multiplierUpdater') => {
      try {
        return (await once(`xstocks ${chain} ${fn}`, () => client(chain).readContract({ address: tsla.address as Address, abi: BACKED, functionName: fn }))).toLowerCase();
      } catch {
        return null;
      }
    };
    roles.push({ chain_id: chain, minter: await read('minter'), multiplier_updater: await read('multiplierUpdater') });
  }
  return { sample: 'TSLAx', sample_address: tsla.address, roles };
}

const readOn = new Date().toISOString().slice(0, 10);
const ondoChains = [await supplyRead('ondo', 1), await supplyRead('ondo', 56)];
const xChains = [await supplyRead('xstocks', 1), await supplyRead('xstocks', 56)];
const answersNow = (id: string) => JSON.parse(readFileSync(out(`../curated/issuer-facts/${id}.json`), 'utf8')).answers ?? null;
const ondo = ondoFacts(readOn, ondoChains, await ondoProbe(), answersNow('ondo'));
const xstocks = xstocksFacts(readOn, xChains, await xstocksProbe(), answersNow('xstocks'));
writeFileSync(out('../curated/issuer-facts/ondo.json'), JSON.stringify(ondo, null, 2) + '\n');
writeFileSync(out('../curated/issuer-facts/xstocks.json'), JSON.stringify(xstocks, null, 2) + '\n');
console.log(JSON.stringify({ ondo: ondo.control, xstocks: xstocks.control }));
