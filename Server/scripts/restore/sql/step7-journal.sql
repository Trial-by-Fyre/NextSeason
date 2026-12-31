-- Runbook step 7 (journal DB): maintenance off; runbook and replay closed.
-- The replay report is kept for the record.
UPDATE flags SET maintenance_mode = 0, runbook_step = 0, runbook_restore_id = NULL,
       runbook_bookmark = NULL, drain_started_at = NULL, restore_detected_at = NULL,
       replay_state = NULL, replay_restore_id = NULL, replay_progress_seq = 0,
       replay_lease_owner = NULL, replay_lease_until = NULL,
       runbook_updated_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND runbook_step = 6 AND runbook_restore_id = '{{restore_id}}';
SELECT runbook_step, maintenance_mode FROM flags WHERE id = 1;
