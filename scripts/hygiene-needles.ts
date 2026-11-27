/**
 * Identity needles for the hygiene gates, read from `.hygiene-needles` at the repository root.
 *
 * The gates that forbid an identity string must not carry it themselves, so the strings live in a
 * git-ignored file: one needle per line, `#` starts a comment, matched case-insensitively as a
 * substring. A missing or empty file is an error, never an empty list — a gate with nothing to look
 * for passes everything.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const NEEDLES_FILE = '.hygiene-needles';

export function parseNeedles(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

export function loadIdentityNeedles(root: string): string[] {
  const path = join(root, NEEDLES_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`${path} is missing: create it with one identity needle per line (it is git-ignored)`);
  }
  const needles = parseNeedles(text);
  if (needles.length === 0) throw new Error(`${path} lists no needles: the hygiene gates would pass everything`);
  return needles;
}

/**
 * For the hygiene TESTS only: the needles when the file exists, `null` when it does not, so a clone
 * without the owner's private file runs the rest of each sweep and skips the identity part visibly.
 * A file that is present but lists nothing is still an error. `npm run export:source` keeps using
 * the strict loader above and refuses to run without the file.
 */
export function loadLocalIdentityNeedles(root: string): string[] | null {
  if (!existsSync(join(root, NEEDLES_FILE))) return null;
  return loadIdentityNeedles(root);
}

/** The title a skipped identity check shows when there is no local file. */
export const IDENTITY_SKIP_REASON = `identity sweep skipped: no local ${NEEDLES_FILE}`;
