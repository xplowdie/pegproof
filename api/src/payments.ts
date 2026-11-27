/**
 * The payments switch (2026-11-27: everything free, x402 kept but off). PAYMENTS "1" turns the x402
 * gate back on for /api/v1/*, the MCP payment flow and the machine-readable payment terms
 * (/.well-known/x402, OpenAPI x-payment-info, the agent registration, the MCP card's prices). Anything
 * else, the deployed "0" included, serves everything free. The human texts (/docs, /llms.txt, /privacy,
 * the MCP instructions, METHODOLOGY.md) are written for free only: turning payments on again means
 * writing the prices back into them first.
 */
import type { Env } from './env.js';

export const paymentsOn = (env: Pick<Env, 'PAYMENTS'>): boolean => env.PAYMENTS === '1';
