/**
 * x402 over MCP, in the shape the official `@x402/mcp` package uses, so its client pays without
 * changes: the payment travels in `params._meta["x402/payment"]`; a call without a usable one gets an
 * `isError` result whose structuredContent is the PaymentRequired object (x402 v2); a settled call
 * carries the facilitator's answer in `result._meta["x402/payment-response"]`. Verification and
 * settlement go through the paid routes' own resource server (x402-gate.ts paymentContext), so the
 * same facilitator, networks and payTo apply. No Bazaar extension is declared: an MCP tool is not a
 * resource the HTTP catalogs can probe. A refusal shows the gate's fixed messages; the facilitator's
 * own reason goes to the server log only, as on the paid routes.
 */
import type { Context } from 'hono';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { VerifyError } from '@x402/core/types';
import type { x402ResourceServer } from '@x402/core/server';
import type { Env } from '../env.js';
import {
  INVALID_PAYMENT,
  PAYMENT_REQUIRED,
  SETTLEMENT_FAILED,
  SETTLEMENT_UNKNOWN,
  VERIFICATION_FAILED,
  paymentContext,
  paymentOptions,
  publicFailedReceipt,
} from '../x402-gate.js';
import { errorResult, type Outcome, type ToolResult } from './protocol.js';

export const MCP_PAYMENT_META_KEY = 'x402/payment';
export const MCP_PAYMENT_RESPONSE_META_KEY = 'x402/payment-response';

const UNAVAILABLE = 'Paid tools are temporarily unavailable.';

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** A v2 payment payload as far as its shape goes; the facilitator judges the rest. */
function paymentOf(meta: Record<string, unknown> | undefined): PaymentPayload | null {
  const p = meta?.[MCP_PAYMENT_META_KEY];
  return isObject(p) && p.x402Version === 2 && isObject(p.accepted) && isObject(p.payload) ? (p as unknown as PaymentPayload) : null;
}

async function terms(
  server: x402ResourceServer,
  requirements: PaymentRequirements[],
  tool: string,
  reason: string,
  outcome: Outcome
): Promise<ToolResult> {
  const required = await server.createPaymentRequiredResponse(requirements, {
    url: `https://pegproof.com/mcp#${tool}`,
    description: `pegproof MCP tool ${tool}`,
    mimeType: 'application/json',
  }, reason);
  return { content: [{ type: 'text', text: JSON.stringify(required) }], structuredContent: required, isError: true, outcome };
}

/**
 * Runs a paid tool: terms when no payment matches the tool's price; else verify, run, and settle only
 * after a successful result. Input is checked by the caller before this, so a bad input is never
 * verified nor settled. A result is returned with its data only once the settlement succeeded.
 */
export async function paidCall(
  c: Context<{ Bindings: Env }>,
  tool: string,
  price: string,
  meta: Record<string, unknown> | undefined,
  run: () => Promise<ToolResult>
): Promise<ToolResult> {
  const ctx = await paymentContext(c);
  if (!ctx) return errorResult(UNAVAILABLE, 'unavailable');
  const { server, payTo, networks } = ctx;
  const requirements: PaymentRequirements[] = [];
  for (const option of paymentOptions(payTo, networks, price)) requirements.push(...(await server.buildPaymentRequirements(option)));

  // No payment at all is a challenge; one that is there but unusable (not v2, wrong shape) is a refusal,
  // so mcp_usage keeps "never paid" apart from "paid wrong".
  const sent = meta?.[MCP_PAYMENT_META_KEY];
  if (sent === undefined || sent === null) return terms(server, requirements, tool, PAYMENT_REQUIRED, 'challenged');
  const payment = paymentOf(meta);
  if (!payment) return terms(server, requirements, tool, INVALID_PAYMENT, 'refused');
  const matched = server.findMatchingRequirements(requirements, payment);
  if (!matched) return terms(server, requirements, tool, INVALID_PAYMENT, 'refused');

  try {
    const verified = await server.verifyPayment(payment, matched, undefined, { tool });
    if (!verified.isValid) {
      console.warn(`mcp: payment for ${tool} refused: ${String(verified.invalidReason)}`);
      return terms(server, requirements, tool, VERIFICATION_FAILED, 'refused');
    }
  } catch (error) {
    if (error instanceof VerifyError) {
      console.warn(`mcp: payment for ${tool} refused: ${String(error.invalidReason)}`);
      return terms(server, requirements, tool, VERIFICATION_FAILED, 'refused');
    }
    console.error(`mcp: verify for ${tool} failed: ${error instanceof Error ? error.message : String(error)}`);
    return errorResult(UNAVAILABLE, 'unavailable');
  }

  const result = await run();
  if (result.isError) return { ...result, outcome: 'error' };

  try {
    const settled = await server.settlePayment(payment, matched, undefined, { tool });
    if (!settled.success) {
      console.error(`mcp: settlement for ${tool} failed: ${String(settled.errorReason)}`);
      const refused = await terms(server, requirements, tool, SETTLEMENT_FAILED, 'refused');
      return { ...refused, _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: publicFailedReceipt(settled) } };
    }
    return { ...result, _meta: { ...(result._meta ?? {}), [MCP_PAYMENT_RESPONSE_META_KEY]: settled }, outcome: 'settled' };
  } catch (error) {
    // Whether the money moved is unknown: new terms would invite a second payment (the paid routes
    // answer a retryable 502 here). The data is not served.
    console.error(`mcp: settle for ${tool} failed: ${error instanceof Error ? error.message : String(error)}`);
    return errorResult(SETTLEMENT_UNKNOWN, 'unavailable', 'refused');
  }
}
