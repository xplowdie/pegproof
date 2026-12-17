/* The B20 monitor's own database (pegproof-b20), apart from the Robinhood collector's. Addresses are
   lowercase hex. Token amounts and multipliers are raw integers kept as decimal strings. */

/* One row per Coinbase-listed B20 token with a mint. backfilled_to and backfill_target bound the history
   a token tracked after the main ingest started still needs: it is ready once backfilled_to reaches
   backfill_target. */
CREATE TABLE IF NOT EXISTS b20_tokens (
  address TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  isin TEXT,
  aave INTEGER NOT NULL DEFAULT 0,
  first_mint_date TEXT,
  listed_multiplier TEXT,
  listed_total_supply TEXT,
  paused_features TEXT NOT NULL DEFAULT '[]',
  backfilled_to INTEGER NOT NULL DEFAULT 0,
  backfill_target INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_listed_at TEXT NOT NULL
);

/* Tokens tracked although Coinbase's list does not name them: created by a sender that created a
   listed token. Their b20_tokens row has last_listed_at ''. A token that later appears on the list
   leaves this table. */
CREATE TABLE IF NOT EXISTS b20_off_list (
  address TEXT PRIMARY KEY,
  creator TEXT NOT NULL,
  created_block INTEGER NOT NULL,
  found_at TEXT NOT NULL
);

/* Decoded logs of the tracked tokens, the supply manager, the factory and the policy registry. The
   unique key makes every replay a no-op. args holds the decoded arguments as JSON. subject is what a
   log is about, so a token's checks read only its own rows: the token's address for its own logs and
   for the supply manager's and factory's logs that name it, 'manager' for the supply manager's
   global acts, 'policy:<id>' for the policy registry's. */
CREATE TABLE IF NOT EXISTS b20_logs (
  id INTEGER PRIMARY KEY,
  block INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  address TEXT NOT NULL,
  event TEXT NOT NULL,
  args TEXT NOT NULL,
  tx_from TEXT,
  tx_to TEXT,
  subject TEXT NOT NULL,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_b20_logs_address_block ON b20_logs (address, block);
CREATE INDEX IF NOT EXISTS idx_b20_logs_subject_block ON b20_logs (subject, block);
/* Which policies each token has used: read on every tick, so it gets its own small index. */
CREATE INDEX IF NOT EXISTS idx_b20_logs_policy_updated ON b20_logs (subject) WHERE event = 'PolicyUpdated';

/* The last block whose logs are fully ingested. It moves only from last_block to a later block. */
CREATE TABLE IF NOT EXISTS b20_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  start_block INTEGER NOT NULL,
  last_block INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

/* State read at a finalized block, kept only when a field changed. A scheduled multiplier flips at
   effective_at with no event, so these reads are the only record of the flip. */
CREATE TABLE IF NOT EXISTS b20_state (
  address TEXT NOT NULL,
  block INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  total_supply TEXT NOT NULL,
  ui_multiplier TEXT NOT NULL,
  new_ui_multiplier TEXT NOT NULL,
  effective_at INTEGER NOT NULL,
  PRIMARY KEY (address, block)
);

/* How much each active minter can mint now: the supply manager's estimatedAllowance and maxAllowances,
   read at the finalized block every tick. The latest read only: the figure moves every second while it
   refills, so its history is not kept. */
CREATE TABLE IF NOT EXISTS b20_allowance_state (
  token TEXT NOT NULL,
  caller TEXT NOT NULL,
  block INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  available TEXT NOT NULL,
  max_allowance TEXT NOT NULL,
  PRIMARY KEY (token, caller)
);
/* The active minters are read from these two events every tick: a partial index keeps that read to them
   instead of every supply manager log. */
CREATE INDEX IF NOT EXISTS idx_b20_logs_caller_events ON b20_logs (block, log_index) WHERE event IN ('CallerConfigured', 'CallerRemoved');
/* The control logs the public summary's record of use reads (core/uses.ts USE_EVENTS, the same names),
   with their subject: the rebuild check's MAX(id), which leaves out tokens off the list, reads this index
   alone. */
CREATE INDEX IF NOT EXISTS idx_b20_logs_control_subject ON b20_logs (id, subject) WHERE event IN ('TokenRegistered', 'RoleGranted', 'RoleRevoked', 'CallerConfigured', 'CallerRemoved', 'RedeemPauserGranted', 'RedeemPauserRevoked', 'RedeemPaused', 'RedeemUnpaused', 'Paused', 'Unpaused', 'Upgraded', 'PolicyUpdated', 'BlocklistUpdated', 'PolicyAdminStaged', 'PolicyAdminUpdated');

/* The latest result of each check per token, as JSON facts with their transactions. */
CREATE TABLE IF NOT EXISTS b20_checks (
  address TEXT NOT NULL,
  check_name TEXT NOT NULL CHECK (check_name IN ('supply', 'mint_path', 'allowance', 'roles', 'multiplier', 'admin')),
  as_of_block INTEGER NOT NULL,
  result TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (address, check_name)
);

/* The once-a-day comparison with Coinbase's list. */
CREATE TABLE IF NOT EXISTS b20_list_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_check_day TEXT,
  last_ok_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS b20_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

/* What the comparison site shows for Coinbase, rebuilt from the stored checks when checks ran or the
   list day changed (src/public-summary-store.ts). The api reads it with the cursor in one statement
   and shows it only when its B20_PUBLIC switch is on. list_day is the list check day it was built on. */
CREATE TABLE IF NOT EXISTS b20_public_summary (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  list_day TEXT,
  built_at TEXT NOT NULL
);

/* What b20_public_summary was built from: the takes counted, the highest control log read and the list
   day of the listed set. The tick's check compares these with the logs instead of parsing the summary's
   JSON, and a rebuild with no new control log on the same list day keeps `uses` from here. */
CREATE TABLE IF NOT EXISTS b20_public_summary_inputs (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  takes INTEGER NOT NULL,
  control_id INTEGER,
  list_day TEXT,
  uses TEXT NOT NULL
);

/* What /coinbase shows as value: every listed token's value estimate (DefiLlama price × supply read
   on Base) and its 7- and 30-day supply changes, rebuilt with the prices (src/core/market.ts). The
   prices of the next build start from this row's, so no table holds them (b20_prices, CoinGecko's
   until 2026-12-04, is no longer read). */
CREATE TABLE IF NOT EXISTS b20_market (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  built_at TEXT NOT NULL
);

/* One row per UTC day for /coinbase's chart: the day's last build. total_usd is NULL when no token was
   priced, never 0. */
CREATE TABLE IF NOT EXISTS b20_market_daily (
  day TEXT PRIMARY KEY,
  total_usd REAL,
  priced INTEGER NOT NULL,
  tokens INTEGER NOT NULL,
  built_at TEXT NOT NULL
);
