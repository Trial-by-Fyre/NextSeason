-- Runbook step 6 after a restore (main DB): MotN waits for the owner (#26 §4.6).
-- MotN's own count may have been higher than the journal's checkpoint, and calls
-- may have been stopped since the restore point. The restored database knows
-- neither. So the account counts as not held here until the owner enters the
-- dashboard's figure: scripts/ops/motn-handover.sh restored <backend> <used>.
UPDATE provider_state SET restored_activation = activated_at, activated_at = NULL
 WHERE provider = 'motn' AND activated_at IS NOT NULL;
INSERT INTO alerts (key, severity, first_at, last_at, count, state)
SELECT 'motn_waits_after_restore', 'critical', CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER),
       CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER), 1, 'open'
  FROM provider_state WHERE provider = 'motn' AND restored_activation IS NOT NULL
ON CONFLICT (key) DO UPDATE SET state = 'open', last_at = excluded.last_at, resolved_at = NULL;
SELECT restored_activation IS NOT NULL AS motn_waits FROM provider_state WHERE provider = 'motn';
