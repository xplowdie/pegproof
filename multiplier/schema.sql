/* The multiplier reader's own database (pegproof-multiplier). Addresses and hashes are lowercase hex,
   multipliers are raw integers kept as decimal strings, times are Unix seconds. */

/* Every UIMultiplierUpdated, UIMultiplierUpdateCancelled and MultiplierUpdated log of the registry's
   tokens on Robinhood Chain (rows of tokens since delisted stay). old is null for the two events
   that do not carry it. For a cancel, new and effective_at are the cancelled update's. The unique key
   makes every replay a no-op. */
CREATE TABLE IF NOT EXISTS mult_events (
  block INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  address TEXT NOT NULL,
  event TEXT NOT NULL,
  old TEXT,
  new TEXT NOT NULL,
  effective_at INTEGER NOT NULL,
  UNIQUE (tx_hash, log_index)
);

/* The last block whose logs are stored. It moves forward on every page read, logs or not, so
   updated_at is how fresh the table is. addresses_hash names the token set it was read for: when
   the registry changes, the chain is read again from the start for the new set. */
CREATE TABLE IF NOT EXISTS mult_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_block INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  addresses_hash TEXT NOT NULL DEFAULT ''
);
