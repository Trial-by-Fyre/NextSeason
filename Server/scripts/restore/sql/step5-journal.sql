-- Runbook step 5 (journal DB): new epoch, once per restore ID. An aborted
-- runbook (no restore) arrives here from step 1.
UPDATE flags SET event_epoch = event_epoch + 1, runbook_step = 5,
       runbook_updated_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND runbook_step IN (1, 4) AND runbook_restore_id = '{{restore_id}}';
SELECT runbook_step, event_epoch, runbook_bookmark FROM flags WHERE id = 1;
