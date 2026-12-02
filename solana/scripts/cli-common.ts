/** What both commands share: the RPC client from the environment, argument flags, and number text. */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RpcClient } from '../src/rpc.js';
import { realSleep } from '../src/sleep.js';

const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
/** The public endpoint allows about 100 requests per 10 seconds per address; 250 ms stays well under. */
const CLI_PACE_MS = 250;

export function envClient(env: Record<string, string | undefined>): RpcClient {
  return { url: env.RPC_URL || PUBLIC_RPC, fetchFn: (i, init) => fetch(i, init), sleep: realSleep, paceMs: CLI_PACE_MS };
}

export const flag = (args: readonly string[], name: string): boolean => args.includes(name);
export const option = (args: readonly string[], name: string): string | null => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};
/** Arguments that are neither flags nor the values of the named options. */
export const positional = (args: readonly string[], withValues: readonly string[]): string[] =>
  args.filter((a, i) => !a.startsWith('--') && !withValues.includes(args[i - 1] ?? ''));

/** A raw integer string with `decimals` as a decimal string, exactly (no floating point). */
export function uiAmount(raw: string | null, decimals: number | null): string {
  if (raw === null || decimals === null) return '-';
  if (decimals === 0) return raw;
  const padded = raw.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

export const short = (k: string | null): string => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '-');

/** Whether the script at `url` is the one node was asked to run (paths compared as paths, so a folder
 * name with a space or an accent still matches). */
export const isMain = (url: string, argv1: string | undefined): boolean => !!argv1 && resolve(fileURLToPath(url)) === resolve(argv1);

/** Text read from the chain (a symbol, an instruction's detail), made safe to print: control characters
 * (escape sequences, carriage returns, new lines) become `?`, so whoever named a token cannot rewrite or
 * hide lines in the reader's terminal. */
export const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

/** printable, for a Markdown table cell: a `|` is escaped so it cannot start a new column. */
export const cell = (text: string): string => printable(text).replace(/\|/g, '\\|');
