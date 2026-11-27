export interface Env {
  DB: D1Database;
  RH_RPC: string;
  ALCHEMY_KEY?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  ANCHOR_MODE: string;
  /**
   * Ops-only manual-trigger shared secret for the guarded `/__tick` fetch handler (index.ts). Unset in
   * normal operation (the cron trigger drives ticks); set only for an on-demand tick. Unset or
   * mismatched gives a bare 404, never 401/403.
   */
  DEBUG_TRIGGER_TOKEN?: string;
  /**
   * Fine-grained GitHub token allowed to dispatch the ingest relay workflow (relay-dispatch.ts).
   * Optional: when unset the tick fetches logs itself and never calls GitHub. The value must never
   * reach a log line, a tick note or an alert body.
   */
  GH_DISPATCH_TOKEN?: string;
  /**
   * The relay workflow to dispatch, `owner/repo/workflow.yml` (a plain var in wrangler.jsonc, not a
   * secret). Unset means no dispatch, as with an unset GH_DISPATCH_TOKEN; a malformed value also
   * means no dispatch, with a tick note (relay-dispatch.ts parseRelayWorkflow).
   */
  RELAY_WORKFLOW?: string;
  /**
   * Envio HyperSync token for reading Robinhood's role registry (control-read.ts). A secret, the same
   * token the B20 monitor uses. Unset means the record of use is not read.
   */
  HYPERSYNC_TOKEN?: string;
  /** HyperSync's Robinhood Chain endpoint (a plain var); control-read.ts has the default. */
  HYPERSYNC_RH_URL?: string;
}

export const MULTIPLIER_SELECTOR = '0xa60bf13d' as const;
