-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-11-anomalies-rule-state.sql
--
-- Section 25 of 2026-09-remote-applied.sql: an index for the api's read of unresolved R2 mints
-- (the Minters pill). An index only: no table changes, no collector deploy. Apply BEFORE the api
-- deploy that reads it (until then that read scans the whole table).
CREATE INDEX IF NOT EXISTS idx_anomalies_rule_state ON anomalies(rule, state);
