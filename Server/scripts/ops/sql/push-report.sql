-- Read-only (#27 §7). Alerts of the last 14 days by day, kind and result.
SELECT date(created_at / 1000, 'unixepoch') AS day, kind, state, COALESCE(reason, '') AS reason, COUNT(*) AS alerts
  FROM deliveries WHERE created_at > (julianday('now') - 2440587.5) * 86400000 - 14 * 86400000
 GROUP BY 1, 2, 3, 4 ORDER BY 1 DESC, 2, 3;
-- Minutes from creating an alert to its first try.
SELECT kind, COUNT(*) AS alerts, ROUND(AVG(first - created_at) / 60000.0, 1) AS average_minutes, ROUND(MAX(first - created_at) / 60000.0, 1) AS longest_minutes
  FROM (SELECT d.kind, d.created_at, MIN(a.started_at) AS first FROM deliveries d JOIN delivery_attempts a ON a.delivery_id = d.id
         WHERE a.started_at > (julianday('now') - 2440587.5) * 86400000 - 14 * 86400000 GROUP BY d.id) GROUP BY kind;
SELECT SUM(disabled_version IS token_version) AS disabled_tokens, SUM(failing_registration_id IS registration_id) AS failing_tokens, COUNT(*) AS tokens FROM apns_tokens;
SELECT fault_code, datetime(fault_at / 1000, 'unixepoch') AS fault_since, datetime(disabling_stopped_at / 1000, 'unixepoch') AS disabling_stopped_since,
       datetime(paused_until / 1000, 'unixepoch') AS paused_until, LENGTH(recent) - LENGTH(REPLACE(recent, '1', '')) AS bad_of_recent, LENGTH(recent) AS recent FROM push_state;
SELECT day, kind, state, count FROM delivery_summaries ORDER BY day DESC LIMIT 60;
