-- Read-only (main DB): the latest write time found in the restored database,
-- to compare with the restore time the owner asked for.
SELECT MAX(t) AS latest_ms FROM (
  SELECT MAX(last_started_at) AS t FROM heartbeats
  UNION ALL SELECT MAX(last_at) FROM alerts
  UNION ALL SELECT MAX(created_at) FROM outbox
  UNION ALL SELECT MAX(detected_at) FROM events
  UNION ALL SELECT MAX(committed_at) FROM security_ops
);
