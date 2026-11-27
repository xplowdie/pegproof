/**
 * The check script served at `GET /t/{ticker}/verify.sh`: plain POSIX sh that re-reads a token's
 * figures with `eth_call` over JSON-RPC (curl only, hex decoded with `bc`), at the block pegproof
 * read them, and prints each chain value next to pegproof's with MATCH, DIFFERS, or NOT CHECKED when
 * the node gave no answer. Exit 0 all match, 1 something differs, 2 something could not be checked. It only reads;
 * nothing is signed or sent.
 *
 * Every value written into the script is checked first (addresses are 40 hex digits, numbers are
 * digits only), so no registry or database value can ever become shell code. A value that fails
 * the check means no script at all.
 *
 * Dependency-free: the plain-node test suite imports this module to run the script with `sh`.
 */

/** Four-byte selectors of the read-only calls the token page and the script use. */
export const SELECTORS = {
  totalSupply: '0x18160ddd',
  uiMultiplier: '0xa60bf13d',
  oraclePaused: '0x7706ba52',
  latestRoundData: '0xfeaf968c',
} as const;

/** Robinhood Chain's id (4663) as eth_chainId returns it. */
export const CHAIN_ID_HEX = '0x1237';

/** The public Robinhood Chain node the page's commands and the script use by default. */
export const DEFAULT_RPC = 'https://rpc.mainnet.chain.robinhood.com';

export interface VerifyScriptInput {
  ticker: string;
  /** the token contract */
  address: string;
  decimals: number;
  /** the block pegproof read every value at */
  block: number;
  totalSupply: string;
  uiMultiplier: string | null;
  /** the token's verified Chainlink feed, if it has one */
  feed: { address: string; decimals: number } | null;
  priceAnswer: string | null;
  /** 1 paused, 0 not paused, null not read */
  pricePaused: number | null;
}

/** A block number as JSON-RPC expects it: 0x-prefixed hex, no leading zeros. */
export function blockHex(block: number): string {
  return `0x${block.toString(16)}`;
}

const ADDRESS = /^0x[0-9a-f]{40}$/;
const DIGITS = /^\d+$/;
const TICKER = /^[A-Za-z0-9.]{1,12}$/;

const smallInt = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max;

/** The functions every script shares. Written without `${`, so it can sit in a template string. */
const PRELUDE = String.raw`# eth_call TO DATA: the hex digits of the result, without 0x; nothing on an error.
eth_call() {
  curl -s "$RPC_URL" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"$1\",\"data\":\"$2\"},\"$BLOCK_HEX\"]}" \
    | tr -d ' \r\n' | sed -n 's/.*"result":"0x\([0-9a-fA-F]*\)".*/\1/p'
}

# word HEX N: the N-th 32-byte word of HEX, counting from 0.
word() {
  printf '%s' "$1" | cut -c "$(($2 * 64 + 1))-$(($2 * 64 + 64))"
}

# dec HEX: the unsigned decimal value of HEX; nothing for nothing.
dec() {
  if [ -z "$1" ]; then return 0; fi
  printf 'ibase=16; %s\n' "$(printf '%s' "$1" | tr 'abcdef' 'ABCDEF')" | bc | tr -d '\\\n'
}

# amount EXPR: EXPR evaluated by bc, on one line, with the leading zero bc leaves out (.5 -> 0.5).
amount() {
  printf '%s\n' "$1" | bc | tr -d '\\\n' | sed 's/^\./0./; s/^-\./-0./'
}

# compare NAME PEGPROOF CHAIN: no answer from the node is NOT CHECKED, never DIFFERS.
compare() {
  got=$3
  if [ -z "$got" ]; then
    got='(no answer: the call failed, or the node has no state at this block)'
    verdict='NOT CHECKED'; UNCHECKED=1
  elif [ "$2" = "$3" ]; then verdict=MATCH
  else verdict=DIFFERS; DIFFERENT=1
  fi
  printf '%s\n  pegproof read: %s\n  chain says:    %s\n  %s\n\n' "$1" "$2" "$got" "$verdict"
}`;

/**
 * The script for one token at its snapshot block, or null when any value is not what it claims
 * to be (see the module comment).
 */
export function verifyScript(i: VerifyScriptInput): string | null {
  const token = i.address.toLowerCase();
  const feed = i.feed ? { address: i.feed.address.toLowerCase(), decimals: i.feed.decimals } : null;
  if (!TICKER.test(i.ticker) || !ADDRESS.test(token) || !smallInt(i.decimals, 77) || !Number.isSafeInteger(i.block) || i.block < 0) return null;
  if (!DIGITS.test(i.totalSupply) || (i.uiMultiplier !== null && !DIGITS.test(i.uiMultiplier))) return null;
  if (feed && (!ADDRESS.test(feed.address) || !smallInt(feed.decimals, 77))) return null;
  if (i.priceAnswer !== null && !DIGITS.test(i.priceAnswer)) return null;
  if (i.pricePaused !== null && i.pricePaused !== 0 && i.pricePaused !== 1) return null;

  const lines: string[] = [
    '#!/bin/sh',
    `# Re-reads ${i.ticker}'s figures on Robinhood Chain and compares them with what pegproof read`,
    `# at block ${i.block}. It only makes eth_calls: read-only, nothing is signed or sent.`,
    '# Needs curl and bc. To ask another Robinhood Chain node: PEGPROOF_RPC=https://your-node sh verify.sh',
    '',
    `RPC_URL=${DEFAULT_RPC}`,
    'if [ -n "$PEGPROOF_RPC" ]; then RPC_URL=$PEGPROOF_RPC; fi',
    `TOKEN=${token}`,
    `BLOCK=${i.block}`,
    `BLOCK_HEX=${blockHex(i.block)}`,
    'DIFFERENT=0',
    'UNCHECKED=0',
    '',
    'for tool in curl bc; do',
    '  if ! command -v "$tool" >/dev/null 2>&1; then',
    '    echo "This script needs $tool, which is not installed here. Nothing was checked." >&2',
    '    exit 2',
    '  fi',
    'done',
    '',
    PRELUDE,
    '',
    // A node on another chain would make every value DIFFERS: check the chain first (4663 = 0x1237).
    `CHAIN=$(curl -s "$RPC_URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | tr -d ' \\r\\n' | sed -n 's/.*"result":"\\(0x[0-9a-fA-F]*\\)".*/\\1/p')`,
    'case "$CHAIN" in',
    `  ${CHAIN_ID_HEX}) ;;`,
    `  '') echo "No answer from $RPC_URL to eth_chainId. Nothing was checked." >&2; exit 2 ;;`,
    `  *) echo "$RPC_URL is not Robinhood Chain (chain id $CHAIN, expected ${CHAIN_ID_HEX}). Nothing was checked." >&2; exit 2 ;;`,
    'esac',
    '',
    'echo "Token $TOKEN at block $BLOCK, asking $RPC_URL"',
    'echo',
    `SUPPLY=$(dec "$(word "$(eth_call "$TOKEN" ${SELECTORS.totalSupply})" 0)")`,
    `compare 'totalSupply()' ${i.totalSupply} "$SUPPLY"`,
    `MULT=$(dec "$(word "$(eth_call "$TOKEN" ${SELECTORS.uiMultiplier})" 0)")`,
    i.uiMultiplier === null
      ? `printf 'uiMultiplier()\\n  pegproof observed no multiplier for this token\\n  chain says:    %s\\n\\n' "$MULT"`
      : `compare 'uiMultiplier()' ${i.uiMultiplier} "$MULT"`,
  ];

  const pricedNow = feed !== null && i.priceAnswer !== null && i.pricePaused !== 1;
  if (feed) {
    lines.push(`FEED=${feed.address}`);
    if (i.pricePaused !== null) {
      lines.push(
        `PAUSED=$(dec "$(word "$(eth_call "$TOKEN" ${SELECTORS.oraclePaused})" 0)")`,
        'case "$PAUSED" in 0) PAUSED=false ;; 1) PAUSED=true ;; esac',
        `compare 'oraclePaused()' ${i.pricePaused === 1 ? 'true' : 'false'} "$PAUSED"`
      );
    }
    if (i.priceAnswer !== null) {
      lines.push(
        `ANSWER=$(dec "$(word "$(eth_call "$FEED" ${SELECTORS.latestRoundData})" 1)")`,
        `compare 'latestRoundData() answer, on the Chainlink feed' ${i.priceAnswer} "$ANSWER"`
      );
    }
  }

  // Shares and value from the CHAIN's values, so the reader sees what they add up to.
  lines.push(
    'if [ -n "$SUPPLY" ] && [ -n "$MULT" ]; then',
    `  RAW=$(amount "$SUPPLY * $MULT / 10^18")`,
    `  printf '%s %s\\n' "Shares outstanding, from the chain's values:" "$(amount "scale=2; $RAW / 10^${i.decimals}")"`,
    'fi'
  );
  if (pricedNow && feed) {
    lines.push(
      // No estimate for no supply: the script never prints $0.
      'if [ -n "$SUPPLY" ] && [ "$SUPPLY" != 0 ] && [ -n "$ANSWER" ]; then',
      `  printf '%s $%s\\n' "Value estimate, from the chain's values:" "$(amount "scale=2; $SUPPLY * $ANSWER / 10^${i.decimals + feed.decimals}")"`,
      'fi'
    );
  }
  lines.push(
    'echo',
    'if [ "$DIFFERENT" = 1 ]; then',
    '  echo "Some values differ. Your node returned something other than what pegproof read at block $BLOCK."',
    '  exit 1',
    'elif [ "$UNCHECKED" = 1 ]; then',
    '  echo "Some values could not be checked: the node gave no answer. It may be rate-limiting, or have no state at block $BLOCK (older blocks may need an archive node)."',
    '  exit 2',
    'else',
    '  echo "All values match what pegproof read at block $BLOCK."',
    'fi',
    ''
  );
  return lines.join('\n');
}
