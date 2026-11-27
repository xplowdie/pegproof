// Checks shared by registry/scripts/onboard-tokens.ts and collector/scripts/onboard-discovery.ts.
//
// WHY: a discovery candidate is any contract that emitted Transfer(0x0, known treasury) logs, and
// a contract can emit those itself. So discovery is a lead, never proof of origin: a candidate
// becomes official only when the operator names its address, and a candidate whose on-chain
// symbol/name collides with an official token or a known impostor is refused unless the operator
// overrides that address explicitly.

import { tickerProblem, nameProblem } from './onchain-strings.js';

const ADDRESS = /^0x[0-9a-f]{40}$/;

/** Parses a comma-separated CLI list of addresses (lowercased). Throws, naming `flag`, on anything
 * that is not 0x + 40 hex characters. */
export function parseAddressList(value: string | undefined, flag: string): string[] {
  if (value === undefined || value.trim() === '') return [];
  return value.split(',').map((raw) => {
    const a = raw.trim().toLowerCase();
    if (!ADDRESS.test(a)) throw new Error(`${flag}: ${JSON.stringify(raw.trim())} is not an address (0x + 40 hex characters)`);
    return a;
  });
}

export interface OfficialRef { ticker: string; name: string; address: string; chain_id: number }
export interface ImpostorRef { ticker: string; name: string; address: string; classification: string }

/** Problems the operator may override per address (--allow-collision): the on-chain symbol or name
 * matches an official token, or the address / symbol is already in known_impostors.json. */
export function collisionProblems(
  address: string,
  symbol: string,
  name: string,
  officials: readonly OfficialRef[],
  impostors: readonly ImpostorRef[]
): string[] {
  const addr = address.toLowerCase();
  const sym = symbol.trim().toUpperCase();
  const nm = name.trim().toLowerCase();
  const out: string[] = [];
  for (const o of officials) {
    if (o.address.toLowerCase() === addr) continue;
    if (o.ticker.toUpperCase() === sym) out.push(`symbol ${JSON.stringify(symbol)} collides with official ticker ${o.ticker} (${o.address})`);
    else if (o.name.trim().toLowerCase() === nm) out.push(`name ${JSON.stringify(name)} collides with official ${o.ticker} (${o.address})`);
  }
  for (const i of impostors) {
    if (i.address.toLowerCase() === addr) out.push(`address is listed in known_impostors.json (${i.classification}, ticker ${i.ticker})`);
    else if (i.ticker.toUpperCase() === sym) out.push(`symbol ${JSON.stringify(symbol)} matches known impostor ticker ${i.ticker} (${i.address})`);
  }
  return out;
}

/** Problems no flag overrides: an on-chain symbol outside the ticker pattern, or a name with
 * control characters or a formula prefix. */
export function stringProblems(symbol: string, name: string): string[] {
  return [tickerProblem(symbol), nameProblem(name)].filter((p): p is string => p !== null);
}
