/**
 * Coinbase's list of tokenized stocks: which B20 tokens to track. Checked once per UTC day; a failed
 * fetch changes nothing and is retried on the next tick.
 */
import { AAVE_SYMBOLS, B20_START_BLOCK } from './config.js';
import { fetchCoinbaseList, isMinted, type ListedToken } from './coinbase.js';

const AAVE = new Set<string>(AAVE_SYMBOLS);

/**
 * Upserts every listed token that has been minted; returns whether the list was read. A token new
 * to the table needs its history from the start block up to where the main ingest already is
 * (backfill_target), read from the cursor inside the same INSERT so an advance cannot slip between.
 */
export async function syncList(db: D1Database, nowIso: string, fetchFn: typeof fetch): Promise<boolean> {
  const day = nowIso.slice(0, 10);
  const check = await db.prepare('SELECT last_check_day FROM b20_list_check WHERE id = 1').first<{ last_check_day: string | null }>();
  if (check?.last_check_day === day) return true;

  let listed: ListedToken[];
  try {
    listed = await fetchCoinbaseList(fetchFn);
  } catch {
    await db
      .prepare('INSERT INTO b20_list_check (id, consecutive_failures) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET consecutive_failures = consecutive_failures + 1')
      .run();
    return false;
  }

  const stmts = listed.filter(isMinted).map((t) =>
    db
      .prepare(
        `INSERT INTO b20_tokens (address, symbol, name, decimals, isin, aave, first_mint_date, listed_multiplier, listed_total_supply,
                                 paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, COALESCE((SELECT last_block FROM b20_cursor WHERE id = 1), ?11), ?12, ?12)
         ON CONFLICT(address) DO UPDATE SET symbol = ?2, name = ?3, decimals = ?4, isin = ?5, aave = ?6, first_mint_date = ?7,
           listed_multiplier = ?8, listed_total_supply = ?9, paused_features = ?10, last_listed_at = ?12`
      )
      .bind(t.address, t.symbol, t.name, t.decimals, t.isin, AAVE.has(t.symbol) ? 1 : 0, t.firstMintDate, t.multiplier, t.totalSupply, JSON.stringify(t.pausedFeatures), B20_START_BLOCK - 1, nowIso)
  );
  // A token now on the list is no longer off it.
  for (const t of listed.filter(isMinted)) stmts.push(db.prepare('DELETE FROM b20_off_list WHERE address = ?').bind(t.address));
  stmts.push(
    db
      .prepare(
        `INSERT INTO b20_list_check (id, last_check_day, last_ok_at, consecutive_failures, tokens) VALUES (1, ?1, ?2, 0, ?3)
         ON CONFLICT(id) DO UPDATE SET last_check_day = ?1, last_ok_at = ?2, consecutive_failures = 0, tokens = ?3`
      )
      .bind(day, nowIso, listed.length)
  );
  await db.batch(stmts);
  return true;
}

/** The senders of the listed tokens' B20Created: whoever made a listed token is taken to be Coinbase. */
const CREATORS = `SELECT DISTINCT tx_from FROM b20_logs
  WHERE event = 'B20Created' AND tx_from IS NOT NULL
    AND lower(json_extract(args, '$.token')) IN (SELECT address FROM b20_tokens WHERE address NOT IN (SELECT address FROM b20_off_list))`;

/**
 * At most this many new off-list tokens per tick, oldest first. The creator is the transaction's
 * signer, which no one else can be; the cap only bounds a surprise, such as the signer turning out to
 * deploy for others too.
 */
export const OFF_LIST_PER_TICK = 50;

/** B20Created rows by those creators for tokens not tracked yet. */
const NEW_OFF_LIST = `SELECT lower(json_extract(args, '$.token')) AS address, json_extract(args, '$.symbol') AS symbol,
    json_extract(args, '$.name') AS name, CAST(json_extract(args, '$.decimals') AS INTEGER) AS decimals, tx_from, block
  FROM b20_logs
  WHERE event = 'B20Created' AND tx_from IN (${CREATORS})
    AND lower(json_extract(args, '$.token')) NOT IN (SELECT address FROM b20_tokens)
  ORDER BY block, log_index LIMIT ${OFF_LIST_PER_TICK}`;

/**
 * Tracks every token made by Coinbase's creators that its list does not name (Coinbase seized tokens
 * of one, DKNGc, on 5 October 2026). Such a token is backfilled from the start block like a listed one
 * and is never listed in the public summary. Returns the tokens added.
 */
export async function syncOffList(db: D1Database, nowIso: string): Promise<number> {
  const found = (await db.prepare(NEW_OFF_LIST).all<{ address: string; symbol: string; name: string; decimals: number; tx_from: string; block: number }>()).results ?? [];
  if (found.length === 0) return 0;
  const stmts = found.flatMap((t) => [
    db
      .prepare(
        `INSERT OR IGNORE INTO b20_tokens (address, symbol, name, decimals, isin, aave, first_mint_date, listed_multiplier, listed_total_supply,
                                           paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at)
         VALUES (?1, ?2, ?3, ?4, NULL, 0, NULL, NULL, NULL, '[]', ?5, COALESCE((SELECT last_block FROM b20_cursor WHERE id = 1), ?5), ?6, '')`
      )
      .bind(t.address, t.symbol, t.name, t.decimals, B20_START_BLOCK - 1, nowIso),
    db.prepare('INSERT OR IGNORE INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, ?, ?, ?)').bind(t.address, t.tx_from, t.block, nowIso),
  ]);
  await db.batch(stmts);
  return found.length;
}
