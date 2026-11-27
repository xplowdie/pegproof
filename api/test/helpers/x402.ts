/**
 * The Coinbase CDP facilitator, mocked at the fetch() boundary: test/setup-x402.ts replaces the
 * test worker's global fetch() with `facilitatorFetch` before any test file loads, so every outbound
 * request the gate makes lands here, and anything that is not a mocked facilitator call throws. No
 * test can reach the real facilitator or any other host. Tests that pay queue their own `/verify`
 * and `/settle` answers with mockVerify/mockSettle.
 */
import { decodePaymentRequiredHeader } from '@x402/core/http';

export const CDP_ORIGIN = 'https://api.cdp.coinbase.com';
export const CDP_PATH = '/platform/v2/x402';

export const BASE = 'eip155:8453';
export const ARBITRUM = 'eip155:42161';
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

/** What the CDP facilitator's `/supported` lists for the two networks, v1 and v2. */
export const SUPPORTED = {
  kinds: [
    { x402Version: 2, scheme: 'exact', network: BASE },
    { x402Version: 2, scheme: 'exact', network: ARBITRUM },
    { x402Version: 1, scheme: 'exact', network: 'base' },
  ],
  extensions: [],
  signers: {},
};

export interface Recorded {
  path: string;
  headers: Record<string, string>;
  body: any;
}

/** Every request the mocked facilitator answered, oldest first. */
export const facilitatorCalls: Recorded[] = [];

/** What `/supported` answers: 'ok' lists both networks; 'base-only' lists v2 exact on Base only;
 * 'v1-only' lists no v2 kind at all; 'down' answers 500 (the facilitator is unreachable); 'hang'
 * answers nothing until releaseSupported() is called (then as 'ok') or the caller aborts the
 * request (as a real fetch() does when its AbortSignal fires). */
export const facilitatorState = {
  supported: 'ok' as 'ok' | 'base-only' | 'v1-only' | 'down' | 'hang',
  /** Delay before any `/supported` answer, in ms (0: at once); the caller's abort still applies. */
  supportedDelayMs: 0,
};

const hanging: Array<() => void> = [];

/** Answers every `/supported` lookup that is hanging ('hang') as 'ok'. */
export function releaseSupported(): void {
  for (const release of hanging.splice(0)) release();
}

function hangingAnswer(signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason));
    hanging.push(() => resolve(json(200, SUPPORTED)));
  });
}

function supportedAnswer(signal: AbortSignal): Response | Promise<Response> {
  switch (facilitatorState.supported) {
    case 'hang':
      return hangingAnswer(signal);
    case 'ok':
      return json(200, SUPPORTED);
    case 'base-only':
      return json(200, { ...SUPPORTED, kinds: SUPPORTED.kinds.filter((k) => k.network !== ARBITRUM) });
    case 'v1-only':
      return json(200, { ...SUPPORTED, kinds: SUPPORTED.kinds.filter((k) => k.x402Version === 1) });
    case 'down':
      return new Response('facilitator down', { status: 500 });
  }
}

/** Waits `ms`, or rejects as a real fetch() does when `signal` aborts first. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });
}

/** An answer that never comes: the request hangs until its AbortSignal fires (a facilitator timeout). */
export function hangUntilAborted(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason));
  });
}

/** A queued answer: the JSON body of a 200, or a whole Response (a facilitator error), or a promise
 * of one (e.g. hangUntilAborted). Throwing from it is a network error (fetch() rejects). */
type Answer = (body: any, signal: AbortSignal) => object | Response | Promise<Response>;
const queued: Record<'/verify' | '/settle', Answer[]> = { '/verify': [], '/settle': [] };

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

/** The stand-in for the test worker's global fetch(). */
export async function facilitatorFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin !== CDP_ORIGIN || !url.pathname.startsWith(`${CDP_PATH}/`)) {
    throw new Error(`network disabled in tests: ${req.method} ${url.origin}${url.pathname}`);
  }
  const path = url.pathname.slice(CDP_PATH.length);
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => (headers[k] = v));
  const text = req.method === 'GET' ? '' : await req.text();
  const body = text ? JSON.parse(text) : null;
  facilitatorCalls.push({ path, headers, body });

  if (path === '/supported' && req.method === 'GET') {
    if (facilitatorState.supportedDelayMs > 0) await abortableDelay(facilitatorState.supportedDelayMs, req.signal);
    return supportedAnswer(req.signal);
  }
  if ((path === '/verify' || path === '/settle') && req.method === 'POST') {
    const answer = queued[path].shift();
    if (!answer) throw new Error(`unexpected facilitator call: POST ${path} (no answer queued)`);
    const answered = await answer(body, req.signal);
    return answered instanceof Response ? answered : json(200, answered);
  }
  throw new Error(`unexpected facilitator call: ${req.method} ${path}`);
}

/** Queue one `/verify` answer. */
export function mockVerify(answer: Answer): void {
  queued['/verify'].push(answer);
}

/** Queue one `/settle` answer. */
export function mockSettle(answer: Answer): void {
  queued['/settle'].push(answer);
}

/** Drops queued answers a test did not consume, so they cannot leak into the next test. */
export function resetFacilitatorMock(): void {
  queued['/verify'].length = 0;
  queued['/settle'].length = 0;
  facilitatorCalls.length = 0;
  facilitatorState.supported = 'ok';
  facilitatorState.supportedDelayMs = 0;
  releaseSupported();
}

/** The payment terms of a 402: v2 carries them base64-encoded in the PAYMENT-REQUIRED header. */
export function paymentRequiredOf(res: Response): any {
  const header = res.headers.get('PAYMENT-REQUIRED');
  if (!header) throw new Error(`no PAYMENT-REQUIRED header on a ${res.status}`);
  return decodePaymentRequiredHeader(header);
}

export const PAYER = '0x1111111111111111111111111111111111111111';

/** A v2 exact-EVM payment payload for `accepted` (one entry of a 402's `accepts`). The signature is
 * a placeholder: the facilitator, mocked, is what judges it. */
export function paymentPayload(accepted: any, resource?: any): any {
  const now = Math.floor(Date.now() / 1000);
  return {
    x402Version: 2,
    ...(resource ? { resource } : {}),
    accepted,
    payload: {
      signature: '0x' + 'ab'.repeat(65),
      authorization: {
        from: PAYER,
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: String(now - 60),
        validBefore: String(now + 600),
        nonce: '0x' + '01'.repeat(32),
      },
    },
  };
}

export { throwawayCdpKey } from './cdp-key.js';
