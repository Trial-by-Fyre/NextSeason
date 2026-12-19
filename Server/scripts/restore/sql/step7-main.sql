-- Runbook step 7 (main DB): messages were dropped during maintenance, so
-- every in-flight outbox row goes back to pending now. Clearing dispatch_id
-- makes any message of the old attempts stale (F4).
UPDATE outbox SET state = 'pending', expected_by = NULL, lease_owner = NULL, lease_until = NULL,
       dispatch_id = NULL, run_owner = NULL, run_until = NULL,
       next_attempt_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE state IN ('enqueued', 'leased');
