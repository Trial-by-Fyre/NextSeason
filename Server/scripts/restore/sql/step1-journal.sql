-- Runbook step 1 (journal DB): maintenance on, new journal fence.
-- Idempotent for the same restore ID; refused while another runbook is open.
-- The drain clock starts only after the main fence is written (step1b).
UPDATE flags SET maintenance_mode = 1, journal_fence = '{{journal_fence}}',
       runbook_step = 1, runbook_restore_id = '{{restore_id}}', drain_started_at = NULL,
       runbook_updated_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND (runbook_step = 0 OR (runbook_step = 1 AND runbook_restore_id = '{{restore_id}}'));
SELECT runbook_step, runbook_restore_id FROM flags WHERE id = 1;
