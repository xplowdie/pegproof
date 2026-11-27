import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createPublicClient, http, parseAbi, type Address } from 'viem';
import { REGISTRY } from '../src/registry.gen.js';
import { descriptionMatchesTicker } from '../src/price-feeds.js';

/**
 * Builds src/price-feeds.gen.ts from Chainlink's published feed directory for Robinhood Chain,
 * keeping only pairs whose feed, read on-chain, names the token's ticker. The directory says
 * which feed is meant for which asset. The chain is what is trusted.
 */
const DIRECTORY_URL = 'https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json';
const RPC = process.env.RH_RPC ?? 'https://rpc.mainnet.chain.robinhood.com';
const abi = parseAbi(['function description() view returns (string)', 'function decimals() view returns (uint8)']);

interface DirectoryEntry { name: string; proxyAddress: string | null }

const here = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.join(here, '..', 'src', 'price-feeds.gen.ts');

const directory = (await (await fetch(DIRECTORY_URL)).json()) as DirectoryEntry[];
const client = createPublicClient({ transport: http(RPC) });
const feeds: { ticker: string; token: string; feed: string; decimals: number; description: string }[] = [];
const skipped: string[] = [];

for (const entry of directory) {
  if (!entry.name.startsWith('Robinhood ') || !entry.proxyAddress) continue;
  const feed = entry.proxyAddress.toLowerCase() as Address;
  const [description, decimals] = await Promise.all([
    client.readContract({ address: feed, abi, functionName: 'description' }),
    client.readContract({ address: feed, abi, functionName: 'decimals' }),
  ]);
  const token = REGISTRY.find((r) => descriptionMatchesTicker(description, r.ticker));
  if (!token) {
    skipped.push(`${entry.name} (${description}): no registry token matches`);
    continue;
  }
  feeds.push({ ticker: token.ticker, token: token.address, feed, decimals: Number(decimals), description });
}

feeds.sort((a, b) => a.ticker.localeCompare(b.ticker));
const body = `// GENERATED — do not edit; npm run gen:feeds

export interface PriceFeed {
  ticker: string;
  token: string;
  feed: string;
  decimals: number;
  description: string;
}

export const PRICE_FEEDS: readonly PriceFeed[] = ${JSON.stringify(feeds, null, 2)};
`;
fs.writeFileSync(outPath, body);
console.log(`wrote ${feeds.length} feeds to ${path.relative(process.cwd(), outPath)}`);
for (const s of skipped) console.log(`skipped: ${s}`);
