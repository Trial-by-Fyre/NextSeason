-- Runbook step 2 (journal DB), immediately before the restore. Refused until
-- the drain has run 11 minutes (writer deadline + cache + margin) and while
-- any journal row is still pending. Leaving step 1 closes the resolver window,
-- so an overlapping resolver run can't write from restored state.
UPDATE flags SET runbook_step = 2, runbook_bookmark = '{{bookmark}}',
       runbook_updated_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND runbook_step = 1 AND runbook_restore_id = '{{restore_id}}'
   AND drain_started_at IS NOT NULL AND drain_started_at + 660000 <= CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
   AND (SELECT COUNT(*) FROM journal WHERE outcome = 'pending') = 0;
SELECT runbook_step FROM flags WHERE id = 1;
