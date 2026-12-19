-- Runbook step 6 (main DB): quota never below the journal's checkpoints (F3).
-- 1. Reservations open at the restore point belong to fenced writers; the
--    call may have happened, so they are settled as used.
UPDATE quota_buckets SET used = used + reserved, provisional_used = provisional_used + provisional_reserved,
       reserved = 0, provisional_reserved = 0
 WHERE reserved > 0 OR provisional_reserved > 0;
UPDATE quota_reservations SET state = 'expired', settled_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE state IN ('reserved', 'dispatched');
-- 2. Raise (or create, M3) each checkpointed bucket. {{checkpoints}} is a
--    SELECT generated from the journal's quota_checkpoints.
INSERT INTO quota_buckets (provider, period_key, hard_limit, planning_limit, provisional_limit,
       used, provisional_used)
SELECT provider, period_key, hard_limit, planning_limit, provisional_limit,
       used_high_water, provisional_high_water
  FROM ({{checkpoints}}) WHERE 1
ON CONFLICT (provider, period_key) DO UPDATE SET
  used = MAX(used, excluded.used),
  provisional_used = MAX(provisional_used, excluded.provisional_used);
SELECT value AS canary FROM config WHERE key = 'restore_canary';
SELECT COALESCE(MAX(seq), 0) AS events_seq FROM events;
