// Robinhood's own list of Stock Tokens: the JSON behind the contract table on
// docs.robinhood.com/chain/contracts/. It is the source of truth for which Robinhood Chain
// addresses are official. Mint-log discovery stays a lead only (anyone can emit those logs).
//
// Shared by the collector's daily check (collector/src/robinhood-list.ts) and the local
// `npm run registry:sync` command (scripts/registry-sync.ts). No viem, no I/O: pure parsing and
// comparison, so both sides import it as is.

import { RH_CHAIN_ID } from './chains.js';
import { nameProblem, tickerProblem } from './onchain-strings.js';

export const ROBINHOOD_ASSETS_URL = 'https://api.robinhood.com/rhj/assets';
export const ASSET_STATUS_ACTIVE = 'ASSET_STATUS_ACTIVE';

/** One chain-4663 deployment of a listed asset. `address` is lowercased. */
export interface RobinhoodAsset {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  status: string;
  /** Decimal string as Robinhood publishes it, e.g. "1.000500000000000000". */
  currentMultiplier: string;
  /** "" when no multiplier change is pending. */
  pendingMultiplier: string;
}

/** A chain-4663 entry whose symbol or name fails the on-chain string rules. Never onboarded. */
export interface InvalidRobinhoodAsset {
  address: string;
  reason: string;
}

export interface ParsedRobinhoodAssets {
  assets: RobinhoodAsset[];
  invalid: InvalidRobinhoodAsset[];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^[0-9]+(\.[0-9]+)?$/;

function shapeError(where: string, what: string): Error {
  return new Error(`robinhood asset list: ${where}: ${what}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Checks the shape of a `GET /rhj/assets` response and returns its chain-4663 entries. Fails
 * closed: anything unexpected throws, so a changed or broken response never reads as "these
 * tokens were removed". Deployments on other chains are ignored. Throws when no chain-4663 entry
 * is left, or when one address appears twice. An entry whose symbol or name fails the registry's
 * on-chain string rules goes to `invalid`, not `assets`.
 */
export function parseRobinhoodAssets(json: unknown): ParsedRobinhoodAssets {
  if (!isObject(json) || !Array.isArray(json.assets)) throw shapeError('top level', 'expected an object with an "assets" array');
  const assets: RobinhoodAsset[] = [];
  const invalid: InvalidRobinhoodAsset[] = [];
  const seen = new Set<string>();

  json.assets.forEach((raw: unknown, i: number) => {
    const where = `assets[${i}]`;
    if (!isObject(raw)) throw shapeError(where, 'not an object');
    const { tokenSymbol, tokenName, tokenDecimals, status, currentMultiplier, pendingMultiplier, deployments } = raw;
    if (typeof tokenSymbol !== 'string') throw shapeError(where, 'tokenSymbol is not a string');
    if (typeof tokenName !== 'string') throw shapeError(where, 'tokenName is not a string');
    if (typeof tokenDecimals !== 'number' || !Number.isInteger(tokenDecimals) || tokenDecimals < 0) {
      throw shapeError(where, 'tokenDecimals is not a non-negative integer');
    }
    if (typeof status !== 'string') throw shapeError(where, 'status is not a string');
    if (typeof currentMultiplier !== 'string' || !DECIMAL.test(currentMultiplier)) {
      throw shapeError(where, 'currentMultiplier is not a decimal string');
    }
    if (typeof pendingMultiplier !== 'string' || (pendingMultiplier !== '' && !DECIMAL.test(pendingMultiplier))) {
      throw shapeError(where, 'pendingMultiplier is neither empty nor a decimal string');
    }
    if (!Array.isArray(deployments)) throw shapeError(where, 'deployments is not an array');

    deployments.forEach((dep: unknown, j: number) => {
      const dWhere = `${where}.deployments[${j}]`;
      if (!isObject(dep)) throw shapeError(dWhere, 'not an object');
      if (typeof dep.chainId !== 'number') throw shapeError(dWhere, 'chainId is not a number');
      if (typeof dep.contractAddress !== 'string' || !ADDRESS.test(dep.contractAddress)) {
        throw shapeError(dWhere, 'contractAddress is not an address');
      }
      if (dep.chainId !== RH_CHAIN_ID) return;
      const address = dep.contractAddress.toLowerCase();
      if (seen.has(address)) throw shapeError(dWhere, `address ${address} is listed twice`);
      seen.add(address);

      const problems = [tickerProblem(tokenSymbol), nameProblem(tokenName)].filter((p): p is string => p !== null);
      if (problems.length > 0) {
        invalid.push({ address, reason: problems.join('; ') });
        return;
      }
      assets.push({
        address,
        symbol: tokenSymbol,
        name: tokenName,
        decimals: tokenDecimals,
        status,
        currentMultiplier,
        pendingMultiplier,
      });
    });
  });

  if (assets.length + invalid.length === 0) throw shapeError('assets', `no chain-${RH_CHAIN_ID} entries`);
  return { assets, invalid };
}

/** What the registry has for one token: enough to compare against the list. */
export interface RegistryRef {
  address: string;
  ticker: string;
}

export type RobinhoodListFinding =
  | { kind: 'new'; address: string; symbol: string }
  | { kind: 'missing'; address: string; ticker: string }
  | { kind: 'inactive'; address: string; ticker: string; status: string }
  | { kind: 'symbol'; address: string; ticker: string; listSymbol: string }
  | { kind: 'invalid'; address: string; reason: string };

/**
 * Compares the parsed list with the registry. Order: list entries in list order (new, or
 * inactive then symbol mismatch), then invalid list entries, then registry tokens absent from the
 * list. A registry token whose list entry is invalid is reported as invalid only, not as missing.
 */
export function diffRobinhoodAssets(parsed: ParsedRobinhoodAssets, registry: readonly RegistryRef[]): RobinhoodListFinding[] {
  const byAddress = new Map(registry.map((r) => [r.address.toLowerCase(), r]));
  const out: RobinhoodListFinding[] = [];
  for (const a of parsed.assets) {
    const ours = byAddress.get(a.address);
    if (!ours) {
      out.push({ kind: 'new', address: a.address, symbol: a.symbol });
      continue;
    }
    if (a.status !== ASSET_STATUS_ACTIVE) out.push({ kind: 'inactive', address: a.address, ticker: ours.ticker, status: a.status });
    if (a.symbol !== ours.ticker) out.push({ kind: 'symbol', address: a.address, ticker: ours.ticker, listSymbol: a.symbol });
  }
  for (const i of parsed.invalid) out.push({ kind: 'invalid', address: i.address, reason: i.reason });
  const listed = new Set([...parsed.assets.map((a) => a.address), ...parsed.invalid.map((i) => i.address)]);
  for (const r of registry) {
    const address = r.address.toLowerCase();
    if (!listed.has(address)) out.push({ kind: 'missing', address, ticker: r.ticker });
  }
  return out;
}

const SCALE_DIGITS = 18;
const SCALE = 10n ** BigInt(SCALE_DIGITS);

/** A list multiplier ("1.0011") as the collector stores ui_multiplier: an integer scaled by 1e18. */
export function multiplierToScaled(decimal: string): bigint {
  if (!DECIMAL.test(decimal)) throw new Error(`multiplier ${JSON.stringify(decimal)} is not a decimal string`);
  const [whole, frac = ''] = decimal.split('.');
  if (frac.length > SCALE_DIGITS) throw new Error(`multiplier ${decimal} has more than ${SCALE_DIGITS} fractional digits`);
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(SCALE_DIGITS, '0'));
}

/** Relative difference above which two multipliers disagree: the collector's daily list check
 * alerts on it, and the token page states it. */
export const MULTIPLIER_REL_TOLERANCE = 1e-6;

const POSITIVE_INTEGER = /^[0-9]+$/;

/** |a - b| / b for two 1e18-scaled multipliers. Exact in integer arithmetic down to 1e-18. */
export function scaledMultiplierRelativeDifference(a: bigint, b: bigint): number {
  if (b <= 0n) throw new Error(`multiplier ${b} is not positive`);
  const diff = a > b ? a - b : b - a;
  // diff / b as a number, keeping 18 digits of precision through the bigint division.
  return Number((diff * SCALE) / b) / Number(SCALE);
}

/**
 * |list - stored| / stored, where `listDecimal` is Robinhood's decimal string and `storedScaled`
 * is a ui_multiplier as the collector stores it (balance_snapshots / public_token_summary: the
 * on-chain uint, 1e18 = 1.0x). Exact in integer arithmetic down to 1e-18.
 */
export function multiplierRelativeDifference(listDecimal: string, storedScaled: string): number {
  if (!POSITIVE_INTEGER.test(storedScaled) || BigInt(storedScaled) === 0n) {
    throw new Error(`stored ui_multiplier ${JSON.stringify(storedScaled)} is not a positive integer`);
  }
  return scaledMultiplierRelativeDifference(multiplierToScaled(listDecimal), BigInt(storedScaled));
}

/** True when two 1e18-scaled integer strings (Robinhood's, then the on-chain one) differ by at most
 * MULTIPLIER_REL_TOLERANCE relative to the on-chain one. Throws on a value that is not an integer
 * string or an on-chain value that is not positive. */
export function multipliersAgree(otherScaled: string, onChainScaled: string): boolean {
  if (!POSITIVE_INTEGER.test(otherScaled)) throw new Error(`multiplier ${JSON.stringify(otherScaled)} is not an integer`);
  if (!POSITIVE_INTEGER.test(onChainScaled) || BigInt(onChainScaled) === 0n) {
    throw new Error(`on-chain multiplier ${JSON.stringify(onChainScaled)} is not a positive integer`);
  }
  return scaledMultiplierRelativeDifference(BigInt(otherScaled), BigInt(onChainScaled)) <= MULTIPLIER_REL_TOLERANCE;
}
