-- One-off, 2026-12-03: the admin check's stored lists become their count, {"events": N}, as run-checks now
-- stores them (storedResult). Rows already converted are left as they are. Run once after the deploy:
--   wrangler d1 execute pegproof-b20 --remote --file=./scripts/admin-counts.sql
UPDATE b20_checks SET result = json_object('events', json_array_length(result))
 WHERE check_name = 'admin' AND json_type(result) = 'array';
