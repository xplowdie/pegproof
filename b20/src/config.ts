/** Fixed addresses and bounds of the B20 monitor. Addresses lowercase. */

/** Coinbase's token supply manager (UUPS proxy): every mint goes through its create(). */
export const SUPPLY_MANAGER = '0xd1ca4dacdf3231011d175351f1f02d15c7c5664c';

/** The B20 factory precompile (base-std StdPrecompiles), which emits B20Created. */
export const FACTORY = '0xb20f000000000000000000000000000000000000';

export const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';

export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

/** The block of the first B20Created: nothing about a B20 token happened before it. */
export const B20_START_BLOCK = 48_379_216;

/** The tokens Aave assesses as collateral on Base, flagged in the registry and reported first. */
export const AAVE_SYMBOLS = ['AAPLc', 'AMZNc', 'GOOGLc', 'METAc', 'MSFTc', 'NVDAc', 'TSLAc', 'SPCXc'] as const;

export const COINBASE_LIST_URL = 'https://api.coinbase.com/v1/tokenized-stocks';
