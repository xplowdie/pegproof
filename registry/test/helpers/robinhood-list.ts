import { readFileSync } from 'node:fs';

/** The committed registry, in the shape of Robinhood's /rhj/assets response: the tests need a list
 * that agrees with the registry, not a copy of Robinhood's data. */
export interface ListAsset {
  tokenSymbol: string;
  tokenName: string;
  tokenDecimals: number;
  status: string;
  currentMultiplier: string;
  pendingMultiplier: string;
  deployments: { contractAddress: string; chainId: number }[];
}

export function robinhoodListFromRegistry(): { assets: ListAsset[] } {
  const records: { address: string; ticker: string; name: string; decimals: number; chain_id: number }[] = JSON.parse(
    readFileSync(new URL('../../data/robinhood-chain.json', import.meta.url), 'utf8')
  );
  return {
    assets: records
      .filter((r) => r.chain_id === 4663)
      .map((r) => ({
        tokenSymbol: r.ticker,
        tokenName: r.name,
        tokenDecimals: r.decimals,
        status: 'ASSET_STATUS_ACTIVE',
        currentMultiplier: '1.000000000000000000',
        pendingMultiplier: '',
        deployments: [{ contractAddress: r.address, chainId: 4663 }],
      })),
  };
}
