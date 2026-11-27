import { OTHER_ISSUER_TOKENS } from './registry.gen.js';

/** "A", "A and B", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The other issuers whose published lists the registry compiles, for prose: derived, so a new
 * list file is named without an edit here. */
export function otherIssuerNames(tokens: readonly { issuer_name: string }[] = OTHER_ISSUER_TOKENS): string {
  return joinNames([...new Set(tokens.map((t) => t.issuer_name))].sort());
}
