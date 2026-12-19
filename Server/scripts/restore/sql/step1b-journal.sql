-- Runbook step 1, after the main fence write (journal DB): start the drain
-- clock. Step 2 refuses until 11 minutes have passed (acceptance H1).
UPDATE flags SET drain_started_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND runbook_step = 1 AND runbook_restore_id = '{{restore_id}}';
SELECT runbook_step, drain_started_at FROM flags WHERE id = 1;
