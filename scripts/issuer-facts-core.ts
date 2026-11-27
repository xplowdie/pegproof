/**
 * The pure part of the issuer facts pass (scripts/issuer-facts.ts): the facts file for Ondo and
 * xStocks from what was read on-chain. Every sentence says only what the reads returned; a read that
 * failed leaves its fact out rather than guessing it.
 */
import type { IssuerFacts } from '../api/src/issuer-facts.js';

export type { IssuerFacts };


export const RESERVES_LINE = 'pegproof sees issuance on-chain, not shares held by a custodian.';

export interface ChainRead {
  chain_id: number;
  listed: number;
  /** null when the supply read failed. */
  with_supply: number | null;
  block: number | null;
}

export interface OndoProbe {
  /** The sample token read, e.g. TSLAon. */
  sample: string;
  /** Per chain: whether the documented GMTokenManager holds MINTER_ROLE on the sample (null: read failed). */
  managerIsMinter: { chain_id: number; manager: string; holds: boolean | null }[];
}

export interface XStocksProbe {
  sample: string;
  /** The sample's address (the same on every chain the list gives). */
  sample_address: string;
  /** Per chain: the sample's minter() and multiplierUpdater() (null: read failed). */
  roles: { chain_id: number; minter: string | null; multiplier_updater: string | null }[];
}

const ONDO_DOCS = 'https://docs.ondo.finance/api-reference/smart-contracts';
const ONDO_ADDRESSES = 'https://docs.ondo.finance/addresses';
const CHAIN = (id: number) => ({ 1: 'Ethereum', 56: 'BNB Chain' })[id] ?? `chain ${id}`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** `answers`: the file's current answers, carried through unchanged (scripts/control-facts.ts writes them). */
export function ondoFacts(readOn: string, chains: ChainRead[], probe: OndoProbe, answers: IssuerFacts['answers']): IssuerFacts {
  const confirmed = probe.managerIsMinter.filter((m) => m.holds === true);
  const minting = confirmed.length
    ? `GMTokenManager holds MINTER_ROLE on ${probe.sample} (${confirmed.map((m) => `${short(m.manager)} on ${CHAIN(m.chain_id)}`).join(', ')}). Per Ondo's docs it mints against a quote signed by Ondo's attestation service, with per-user and per-token rate limits.`
    : `Per Ondo's docs, GMTokenManager mints against a quote signed by Ondo's attestation service; its MINTER_ROLE on ${probe.sample} was not confirmed on-chain in this read.`;
  return {
    issuer: 'ondo',
    read_on: readOn,
    chains,
    control: confirmed.length ? 'One manager contract can mint, against signed quotes, with rate limits' : 'Minting through a manager contract, per the issuer docs',
    minting: { text: minting, source: ONDO_DOCS },
    daily_cap: null,
    multiplier: { text: 'Held by an oracle contract (SyntheticSharesOracle), not by a variable on the token.', source: ONDO_ADDRESSES },
    price_feeds: [],
    reserves_line: RESERVES_LINE,
    answers,
  };
}

export function xstocksFacts(readOn: string, chains: ChainRead[], probe: XStocksProbe, answers: IssuerFacts['answers']): IssuerFacts {
  const read = probe.roles.filter((r) => r.minter !== null);
  const minting = read.length
    ? `${probe.sample}'s minter() returns one address (${read.map((r) => `${short(r.minter!)} on ${CHAIN(r.chain_id)}`).join(', ')}).`
    : `${probe.sample}'s minter() could not be read in this pass.`;
  const updaters = probe.roles.filter((r) => r.multiplier_updater !== null);
  const multiplier = updaters.length
    ? `A multiplier variable on the token, changed by one multiplierUpdater address (${updaters.map((r) => `${short(r.multiplier_updater!)} on ${CHAIN(r.chain_id)}`).join(', ')}).`
    : 'A multiplier variable on the token; its updater could not be read in this pass.';
  return {
    issuer: 'xstocks',
    read_on: readOn,
    chains,
    control: read.length ? 'One minter address per token' : 'Minter not read yet',
    minting: { text: minting, source: `https://etherscan.io/address/${probe.sample_address}` },
    daily_cap: null,
    multiplier: { text: multiplier, source: `https://etherscan.io/address/${probe.sample_address}` },
    price_feeds: [],
    reserves_line: RESERVES_LINE,
    answers,
  };
}
