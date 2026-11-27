/**
 * Daily use counts of the MCP server (mcp_usage, collector/schema.sql): one upsert per counted
 * request, and for a call that ended in an error a second one in mcp_errors with its reason. They
 * tell agents, which call tools, from directory scanners, which connect, list and probe tools with
 * empty arguments. No wallet, no argument, no IP is stored, and a failing count never fails the answer.
 */
import type { ErrorReason, Outcome } from './protocol.js';

export interface UsageRow {
  method: string;
  tool: string;
  client: string;
  ua: string;
  outcome: Outcome;
  /** With outcome 'error': why. Missing on an error, it counts as internal. */
  reason?: ErrorReason;
}

const CLIENT_MAX = 64;
const UA_MAX = 40;

/** The first product token of a User-Agent ("agent-x/1.2 (linux; …)" → "agent-x/1.2"), or ''. */
export function uaProduct(header: string | undefined): string {
  return (header ?? '').trim().split(/\s+/)[0]!.slice(0, UA_MAX);
}

export async function countUsage(db: D1Database, row: UsageRow, nowIso: string): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO mcp_usage (day, method, tool, client, ua, outcome, n) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(day, method, tool, client, ua, outcome) DO UPDATE SET n = n + 1`
      )
      .bind(nowIso.slice(0, 10), row.method, row.tool, row.client.slice(0, CLIENT_MAX), row.ua, row.outcome)
      .run();
  } catch (error) {
    console.error(`mcp: usage count failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (row.outcome !== 'error') return;
  try {
    await db
      .prepare(
        `INSERT INTO mcp_errors (day, tool, client, reason, n) VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(day, tool, client, reason) DO UPDATE SET n = n + 1`
      )
      .bind(nowIso.slice(0, 10), row.tool, row.client.slice(0, CLIENT_MAX), row.reason ?? 'internal')
      .run();
  } catch (error) {
    console.error(`mcp: error reason count failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
