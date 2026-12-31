-- Runbook step 6 (main DB): quota never below the journal's checkpoints (F3).
-- 1. Reservations open at the restore point belong to fenced writers; the
--    call may have happened, so they are settled as used.
UPDATE quota_buckets SET used = used + reserved, provisional_used = provisional_used + provisional_reserved,
       reserved = 0, provisional_reserved = 0
 WHERE reserved > 0 OR provisional_reserved > 0;
UPDATE quota_reservations SET state = 'expired', settled_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE state IN ('reserved', 'dispatched');
-- 2. Raise (or create, M3) each checkpointed bucket. {{checkpoints}} is a
--    SELECT generated from the journal's quota_checkpoints. After an owner's
--    correction (#26 §4.7) the checkpoint has a newer epoch, and its lower count
--    is the right one. If only the bucket has the newer epoch, the correction
--    never finished: the higher count wins and the epoch goes back, so the two
--    databases agree again.
INSERT INTO quota_buckets (provider, period_key, hard_limit, planning_limit, provisional_limit,
       used, provisional_used, correction_epoch, provider_used_seen, counted_at_seen)
SELECT provider, period_key, hard_limit, planning_limit, provisional_limit,
       used_high_water, provisional_high_water, correction_epoch, provider_used_seen, used_high_water
  FROM ({{checkpoints}}) WHERE 1
ON CONFLICT (provider, period_key) DO UPDATE SET
  used = CASE WHEN excluded.correction_epoch > correction_epoch THEN excluded.used ELSE MAX(used, excluded.used) END,
  provisional_used = CASE WHEN excluded.correction_epoch > correction_epoch THEN excluded.provisional_used
                          ELSE MAX(provisional_used, excluded.provisional_used) END,
  provider_used_seen = CASE WHEN excluded.correction_epoch > correction_epoch THEN excluded.provider_used_seen
                            ELSE MAX(provider_used_seen, excluded.provider_used_seen) END,
  counted_at_seen = CASE WHEN excluded.correction_epoch > correction_epoch THEN excluded.used ELSE MAX(used, excluded.used) END,
  unsaved_used = CASE WHEN excluded.correction_epoch > correction_epoch THEN NULL ELSE unsaved_used END,
  correction_epoch = excluded.correction_epoch;
SELECT value AS canary FROM config WHERE key = 'restore_canary';
SELECT COALESCE(MAX(seq), 0) AS events_seq FROM events;
