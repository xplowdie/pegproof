import {
  createPublicClient,
  http,
  parseAbi,
  encodeFunctionData,
  decodeFunctionResult,
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  type PublicClient,
  type Address,
  type Hex,
} from 'viem';
import { MULTIPLIER_SELECTOR, type Env } from './env.js';

export interface Clients {
  /** Alchemy client for pinned, anchor-blocked state reads and resolveAnchors' getBlock call. */
  pinned: PublicClient;
  /** Non-batch client on env.RH_RPC for ingest's eth_getLogs (see LOGS_CLIENT_CONFIG). */
  logs: PublicClient;
}

export interface AnchorPoint {
  number: bigint;
  hash: string;
}

export interface Anchors {
  anchor: AnchorPoint;
  finalized: AnchorPoint;
}

export interface TokenRef {
  address: string;
  treasuries: readonly string[];
  /** Verified Chainlink feed for this token, when one exists (price-feeds.gen.ts). */
  priceFeed?: { feed: string; decimals: number };
}

export interface PriceReading {
  answer: bigint;
  decimals: number;
  /** Feed round timestamp, unix seconds. */
  updatedAt: number;
  /** Token-level oraclePaused() - true during a corporate action. */
  paused: boolean;
}

export interface TokenState {
  totalSupply: bigint | Error;
  treasuryBalance: bigint | null | Error;
  uiMultiplier: bigint | null | Error;
  price: PriceReading | null | Error;
}

const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);

const priceAbi = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function oraclePaused() view returns (bool)',
]);

/**
 * Pinned (Alchemy) client with viem's default client-level retry off. viem retries fire after a
 * backoff, outside the batch window, so each becomes its own HTTP request: a 40-token bootstrap
 * tick measured 114 subrequests instead of ~2-4 (past the Free plan's 50 per invocation, and Alchemy
 * calls either way). readTokenState's single retry pass is the only retry pinned reads get.
 */
const PINNED_BATCH = { batch: { batchSize: 100 }, retryCount: 0 } as const;

/**
 * Non-batch client for eth_getLogs. RH RPC answers Cloudflare egress
 * with ~75 s bursts of HTTP 429; under a batch transport viem's batch-response mapper crashes on
 * the non-array error body ("Cannot read properties of undefined (reading 'error')"), which
 * ingest cannot classify. Without `batch` the same 429 surfaces as a typed HttpRequestError or
 * RpcRequestError. The batch branch lives in the transport itself, so ingest's rawRequest needs a
 * separate client, not just a different call path. `retryCount: 0` leaves ingest's withRetry as
 * the only retry; `timeout: 20_000` makes a request inside a 429 burst fail on its own timeout.
 */
const LOGS_CLIENT_CONFIG = { retryCount: 0, timeout: 20_000 } as const;

/** The Alchemy key in an `.../v2/<key>` URL, used only to redact it from error text. */
function keyFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const m = url.match(/\/v2\/([^/?]+)/);
  return m?.[1] ?? null;
}

/** Replaces the Alchemy key from the client's transport URL with 'ALCHEMY_KEY_REDACTED' in a
 * caught error's message and stack, before it is stored or rethrown. */
function redact(e: unknown, url: string | undefined): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  const key = keyFromUrl(url);
  if (!key) return err;
  const redacted = new Error(err.message.replaceAll(key, 'ALCHEMY_KEY_REDACTED'));
  redacted.name = err.name;
  if (err.stack) redacted.stack = err.stack.replaceAll(key, 'ALCHEMY_KEY_REDACTED');
  return redacted;
}

function transportUrl(client: PublicClient): string | undefined {
  return (client.transport as { url?: string }).url;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Anchor reads are cheap and idempotent: one retry rides out a transient failure. */
const ANCHOR_RETRY_DELAY_MS = 2000;

/** Runs `fn`; on failure waits `delayMs` and runs it once more, letting a second failure propagate. */
async function withOneRetry<T>(fn: () => Promise<T>, delayMs: number): Promise<T> {
  try {
    return await fn();
  } catch {
    await sleep(delayMs);
    return fn();
  }
}

// Rate-limit text in HTTP status text or JSON-RPC error bodies, including Alchemy's CU/s throttle
// ("compute units per second", no 429 in it). Exact phrases only, so a genuine revert or an
// unrelated transport error is never retried as if it might clear.
const RATE_LIMIT_TEXT_PATTERN = /429|too many requests|compute units per second/i;

// Alchemy load-balances, so the node serving the pinned eth_call can lag the node that served the
// anchor and answer "header not found" for a block that exists. Another node has it a second
// later, so this gets the same single retry as a rate limit.
const NODE_BEHIND_TEXT_PATTERN = /header not found/i;

/** True when the node that served a pinned read had not reached the anchor block yet. */
export function isNodeBehind(e: Error): boolean {
  return NODE_BEHIND_TEXT_PATTERN.test(e.message);
}

/** True for a pinned-read failure worth one retry: a rate limit, or a node behind the anchor block. */
function isRetryableReadError(e: Error): boolean {
  return RATE_LIMIT_TEXT_PATTERN.test(e.message) || NODE_BEHIND_TEXT_PATTERN.test(e.message);
}

/** ~1 s: clears Alchemy's per-second rate window without adding much to a tick. */
const RATE_LIMIT_RETRY_DELAY_MS = 1000;

// Same text viem's own node-error classifier (getNodeError) tests against, case-insensitively.
const REVERT_TEXT_PATTERN = /execution reverted|gas required exceeds allowance/i;

/**
 * Classifies a caught pinned-call error as a genuine on-chain execution revert (vs. anything else —
 * a transport failure, timeout, rate limit, malformed response, etc.). Conservative by design: this
 * returns true only on a positive signal (a typed revert error anywhere in the cause chain, a
 * JSON-RPC error code 3, or revert text in shortMessage/message); everything else is `false`, so the
 * caller treats it as a real failure rather than fabricating an "absent" result.
 */
function isExecutionReverted(e: unknown): boolean {
  if (e instanceof ExecutionRevertedError || e instanceof ContractFunctionRevertedError) return true;

  if (e instanceof BaseError) {
    const found = e.walk(
      (err) =>
        err instanceof ExecutionRevertedError ||
        err instanceof ContractFunctionRevertedError ||
        (err as { code?: unknown } | null)?.code === 3
    );
    if (found) return true;
  }

  const shortMessage = typeof (e as { shortMessage?: unknown })?.shortMessage === 'string'
    ? (e as { shortMessage: string }).shortMessage
    : '';
  const message = e instanceof Error ? e.message : '';
  return REVERT_TEXT_PATTERN.test(shortMessage) || REVERT_TEXT_PATTERN.test(message);
}

/**
 * Builds the chain clients: `pinned` on Alchemy, `logs` a non-batch client on env.RH_RPC.
 * ANCHOR_MODE must be 'alchemy-finalized' and ALCHEMY_KEY must be set; anything else throws.
 * There is no public-RPC fallback for pinned reads: in our probe, public-RPC pinning succeeded
 * 5/12 times at safe depth and 0/12 at finalized depth, while Alchemy pinning succeeded 12/12.
 */
export function makeClients(env: Env): Clients {
  if (env.ANCHOR_MODE !== 'alchemy-finalized') {
    throw new Error(`unsupported ANCHOR_MODE: ${env.ANCHOR_MODE} (only alchemy-finalized is supported)`);
  }
  if (!env.ALCHEMY_KEY) {
    throw new Error(
      "ANCHOR_MODE=alchemy-finalized requires ALCHEMY_KEY; refusing to fall back to public RPC for pinned reads " +
        '(public-RPC pinning succeeded 5/12 at safe depth and 0/12 at finalized depth in our probe)'
    );
  }
  const logs = createPublicClient({ transport: http(env.RH_RPC, LOGS_CLIENT_CONFIG) });
  const pinned = createPublicClient({
    transport: http(`https://robinhood-mainnet.g.alchemy.com/v2/${env.ALCHEMY_KEY}`, PINNED_BATCH),
  });
  return { pinned, logs };
}

/**
 * Resolves this tick's anchor: the finalized block, read from `pinned` (Alchemy), because the
 * public RPC intermittently refuses eth_getBlockByNumber from Cloudflare egress. `anchor` and
 * `finalized` are the same block. The call is retried once after ANCHOR_RETRY_DELAY_MS; a second
 * failure throws, with the Alchemy key redacted.
 */
export async function resolveAnchors(clients: Clients): Promise<Anchors> {
  try {
    const finalized = await withOneRetry(
      () => clients.pinned.getBlock({ blockTag: 'finalized' }),
      ANCHOR_RETRY_DELAY_MS
    );
    if (finalized.number === null || finalized.hash === null) {
      throw new Error('finalized block is missing number/hash (pending block?)');
    }

    const finalizedPoint: AnchorPoint = { number: finalized.number, hash: finalized.hash };
    return { anchor: finalizedPoint, finalized: finalizedPoint };
  } catch (e) {
    throw redact(e, transportUrl(clients.pinned));
  }
}

async function readTotalSupply(pinned: PublicClient, to: Address, blockNumber: bigint): Promise<bigint | Error> {
  try {
    const { data } = await pinned.call({
      to,
      data: encodeFunctionData({ abi: erc20, functionName: 'totalSupply' }),
      blockNumber,
    });
    return decodeFunctionResult({ abi: erc20, functionName: 'totalSupply', data: data as Hex }) as bigint;
  } catch (e) {
    return redact(e, transportUrl(pinned));
  }
}

async function readTreasuryBalance(
  pinned: PublicClient,
  to: Address,
  treasuries: readonly string[],
  blockNumber: bigint
): Promise<bigint | null | Error> {
  if (treasuries.length === 0) return null;
  try {
    const balances = await Promise.all(
      treasuries.map(async (treasury) => {
        const { data } = await pinned.call({
          to,
          data: encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [treasury as Address] }),
          blockNumber,
        });
        return decodeFunctionResult({ abi: erc20, functionName: 'balanceOf', data: data as Hex }) as bigint;
      })
    );
    return balances.reduce((sum, b) => sum + b, 0n);
  } catch (e) {
    return redact(e, transportUrl(pinned));
  }
}

async function readUiMultiplier(
  pinned: PublicClient,
  to: Address,
  blockNumber: bigint
): Promise<bigint | null | Error> {
  try {
    const { data } = await pinned.call({ to, data: MULTIPLIER_SELECTOR, blockNumber });
    if (!data || data === '0x') return null;
    return BigInt(data);
  } catch (e) {
    // Only a genuine revert means "no multiplier" (null). Anything else is an Error, so a transient
    // failure never becomes a NULL ui_multiplier without an incident.
    if (isExecutionReverted(e)) return null;
    return redact(e, transportUrl(pinned));
  }
}

/**
 * Reads the token's Chainlink price at `blockNumber`. null = no feed, or a non-positive answer
 * (a feed that has never reported). An Error is returned, never thrown, so a failed price read
 * can never cost the supply snapshot it annotates. oraclePaused() is read from the TOKEN
 * contract (the feed itself does not implement it), and a token that reverts on it is treated
 * as not paused.
 */
async function readPrice(
  pinned: PublicClient,
  token: Address,
  priceFeed: TokenRef['priceFeed'],
  blockNumber: bigint
): Promise<PriceReading | null | Error> {
  if (!priceFeed) return null;
  try {
    const [round, paused] = await Promise.all([
      pinned.readContract({ address: priceFeed.feed as Address, abi: priceAbi, functionName: 'latestRoundData', blockNumber }),
      pinned
        .readContract({ address: token, abi: priceAbi, functionName: 'oraclePaused', blockNumber })
        .catch((e: unknown) => {
          if (isExecutionReverted(e)) return false;
          throw e;
        }),
    ]);
    const answer = round[1];
    if (answer <= 0n) return null;
    return { answer, decimals: priceFeed.decimals, updatedAt: Number(round[3]), paused };
  } catch (e) {
    return redact(e, transportUrl(pinned));
  }
}

/**
 * Reads totalSupply(), balanceOf() summed over the token's treasuries, the ui-multiplier selector
 * and the price at `blockNumber`. Each call is caught on its own, so one failure never fails
 * another field or token. Fields that failed with a retryable error (isRetryableReadError) get one
 * more read after RATE_LIMIT_RETRY_DELAY_MS; anything still failing is returned as a redacted Error.
 */
export async function readTokenState(
  pinned: PublicClient,
  tokens: readonly TokenRef[],
  blockNumber: bigint
): Promise<Map<string, TokenState>> {
  const result = new Map<string, TokenState>();

  await Promise.all(
    tokens.map(async (token) => {
      const to = token.address as Address;
      const [totalSupply, treasuryBalance, uiMultiplier, price] = await Promise.all([
        readTotalSupply(pinned, to, blockNumber),
        readTreasuryBalance(pinned, to, token.treasuries, blockNumber),
        readUiMultiplier(pinned, to, blockNumber),
        readPrice(pinned, to, token.priceFeed, blockNumber),
      ]);
      result.set(token.address, { totalSupply, treasuryBalance, uiMultiplier, price });
    })
  );

  const retryCandidates = tokens.filter((token) => {
    const s = result.get(token.address);
    return (
      !!s &&
      ((s.totalSupply instanceof Error && isRetryableReadError(s.totalSupply)) ||
        (s.treasuryBalance instanceof Error && isRetryableReadError(s.treasuryBalance)) ||
        (s.uiMultiplier instanceof Error && isRetryableReadError(s.uiMultiplier)))
    );
  });

  if (retryCandidates.length > 0) {
    await sleep(RATE_LIMIT_RETRY_DELAY_MS);
    await Promise.all(
      retryCandidates.map(async (token) => {
        const to = token.address as Address;
        const prev = result.get(token.address)!;
        const [totalSupply, treasuryBalance, uiMultiplier] = await Promise.all([
          prev.totalSupply instanceof Error && isRetryableReadError(prev.totalSupply)
            ? readTotalSupply(pinned, to, blockNumber)
            : prev.totalSupply,
          prev.treasuryBalance instanceof Error && isRetryableReadError(prev.treasuryBalance)
            ? readTreasuryBalance(pinned, to, token.treasuries, blockNumber)
            : prev.treasuryBalance,
          prev.uiMultiplier instanceof Error && isRetryableReadError(prev.uiMultiplier)
            ? readUiMultiplier(pinned, to, blockNumber)
            : prev.uiMultiplier,
        ]);
        // The price is an annotation: kept from the first pass, not worth a retry delay.
        result.set(token.address, { totalSupply, treasuryBalance, uiMultiplier, price: prev.price });
      })
    );
  }

  return result;
}
