-- Runbook step 3 (journal DB), after main migrations are re-applied.
UPDATE flags SET runbook_step = 3,
       runbook_updated_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND runbook_step = 2 AND runbook_restore_id = '{{restore_id}}';
SELECT runbook_step FROM flags WHERE id = 1;
