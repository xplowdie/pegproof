/* The Solana reader's own database (pegproof-solana), apart from the Robinhood collector's and B20's.
   Keys and mints are base58. Supply and amounts are raw integers kept as decimal strings. */

/* The latest read of each listed mint's powers. powers_json is the whole MintPowers but supply, and a row is
   written only when the read changed something (core/diff.ts), so slot and read_at say since when it is so.
   A row that predates a field the reader now has is rewritten once, and then they say when that was. */
CREATE TABLE IF NOT EXISTS sol_state (
  mint TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  symbol TEXT NOT NULL,
  powers_json TEXT NOT NULL,
  slot INTEGER NOT NULL,
  read_at TEXT NOT NULL
);

/* Supply apart, so the frequent mints and burns rewrite one small row. */
CREATE TABLE IF NOT EXISTS sol_supply (
  mint TEXT PRIMARY KEY,
  supply TEXT,
  slot INTEGER NOT NULL,
  read_at TEXT NOT NULL
);

/* A key gained or lost a power, a pause, a multiplier set, a mint gone or back (core/diff.ts). */
CREATE TABLE IF NOT EXISTS sol_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mint TEXT NOT NULL,
  symbol TEXT NOT NULL,
  issuer TEXT NOT NULL,
  kind TEXT NOT NULL,
  field TEXT,
  old TEXT,
  new TEXT,
  slot INTEGER NOT NULL,
  seen_at TEXT NOT NULL
);
/* The summary's last 20 key changes (the WHERE matches its query word for word, so the index serves it),
   the 24-hour multiplier count, and one mint's changes. */
CREATE INDEX IF NOT EXISTS sol_changes_keys ON sol_changes (issuer, id) WHERE kind IN ('power', 'missing', 'back');
CREATE INDEX IF NOT EXISTS sol_changes_kind_time ON sol_changes (issuer, kind, seen_at);
CREATE INDEX IF NOT EXISTS sol_changes_mint ON sol_changes (mint, id);

/* What a watched key did (core/classify.ts). ix orders a key's uses inside one transaction. mint is ''
   when the instruction names none. */
CREATE TABLE IF NOT EXISTS sol_uses (
  signature TEXT NOT NULL,
  key TEXT NOT NULL,
  ix INTEGER NOT NULL,
  issuer TEXT NOT NULL,
  kind TEXT NOT NULL,
  mint TEXT NOT NULL,
  listed INTEGER NOT NULL,
  amount TEXT,
  from_addr TEXT,
  from_owner TEXT,
  to_addr TEXT,
  new_authority TEXT,
  detail TEXT,
  via TEXT NOT NULL,
  failed INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  block_time INTEGER,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (signature, key, ix)
);
/* The last 24 hours of an issuer, each key's last use, the creations off the list, one mint's uses. */
CREATE INDEX IF NOT EXISTS sol_uses_issuer_time ON sol_uses (issuer, block_time);
CREATE INDEX IF NOT EXISTS sol_uses_key_slot ON sol_uses (key, slot);
CREATE INDEX IF NOT EXISTS sol_uses_created ON sol_uses (issuer, slot) WHERE kind = 'create_mint';
/* Freezes, pauses and key changes stay on the page whatever their age. Its WHERE must read exactly as
   store.ts NOTABLE_SQL's, or the query stops using it (a test checks the plan). */
CREATE INDEX IF NOT EXISTS sol_uses_notable ON sol_uses (issuer, slot) WHERE kind IN ('freeze', 'thaw', 'pause', 'resume', 'set_authority');
CREATE INDEX IF NOT EXISTS sol_uses_mint ON sol_uses (mint, slot);

/* The watched keys (mint, freeze, pause authorities and permanent delegates). last_signature is the
   cursor, and since_slot, for a key found after the first run, is where it gained the power. backlog
   is how many of its transactions wait for a later minute, stuck_tries how many minutes the next one
   has not been served. */
CREATE TABLE IF NOT EXISTS sol_keys (
  key TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  powers TEXT NOT NULL,
  last_signature TEXT,
  since_slot INTEGER,
  backlog INTEGER NOT NULL DEFAULT 0,
  stuck_tries INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

/* One summary per issuer for the site (core/summary.ts). */
CREATE TABLE IF NOT EXISTS sol_summary (
  issuer TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  built_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sol_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)
