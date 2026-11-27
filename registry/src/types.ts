export type Address = `0x${string}`;
export type Verification = 'verified' | 'rpc-only' | 'dune-only';
export type EmissionMechanism = 'treasury' | 'direct-mint' | 'unknown';
export type Classification = 'official' | 'impostor' | 'unrelated' | 'unknown';
export interface SourceRef { url: string; as_of: string }

export interface RegistryRecord {
  ticker: string;
  name: string;
  underlying: string;
  issuer: string;                                   // 'robinhood' | 'robinhood-eu-classic' | later issuers
  chain_id: number;
  address: Address;
  decimals: number;
  standard: 'erc20';
  dividend_mechanism: { type: string; notes?: string } | null;
  emission_mechanism: EmissionMechanism;            // detector reads semantics from here
  treasury_addresses: Address[];                    // EMISSION addresses only — may be empty when unknown — never guessed
  redemption_addresses: Address[];                  // burn-origin/redemption addresses, disjoint from treasury_addresses — may be empty when unknown — never guessed
  oracle_feed: { provider: string; address: Address } | null;
  verification: Verification;
  status: 'active' | 'delisted' | 'unknown';
  first_seen: string;                               // YYYY-MM-DD
  sources: SourceRef[];                             // min 1
}

export interface ImpostorRecord {
  ticker: string;
  name: string;
  chain_id: number;
  address: Address;
  classification: Exclude<Classification, 'official'>;  // impostor | unrelated | unknown
  mimics?: Address;                                  // REQUIRED when classification === 'impostor'
  evidence: string;
  sources: SourceRef[];
}

export interface OnchainFacts {
  address: Address;
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: string;                               // uint256 as string, never number
  bytecodeHash: `0x${string}`;
  asOfBlock: string;
}

export interface Candidate {
  chainId: number;
  address: Address;
  ticker?: string;
  hintOfficial?: boolean;                            // seed marks documented-official entries
  source: 'seed' | 'dune';
  sourceUrl: string;
  sourceClass?: 'docs' | 'catalog';                  // seed provenance: docs.robinhood.com table vs. verified catalog
  redactName?: boolean;                              // disclosed-redaction policy: on-chain name() is offensive; never host it verbatim
}
