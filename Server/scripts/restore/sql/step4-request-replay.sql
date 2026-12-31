-- Runbook step 4 (journal DB), Phase 2 §4.3: ask the Worker's runbook-window
-- job to replay. runbook_step stays 3. Repeating it for the same restore ID
-- changes nothing (it never restarts a running or finished replay).
UPDATE flags SET replay_state = 'requested', replay_restore_id = '{{restore_id}}', replay_progress_seq = 0,
       replay_lease_owner = NULL, replay_lease_until = NULL
 WHERE id = 1 AND maintenance_mode = 1 AND runbook_step = 3 AND runbook_restore_id = '{{restore_id}}'
   AND (replay_restore_id IS NULL OR replay_restore_id <> '{{restore_id}}');
SELECT runbook_step, replay_state, replay_restore_id, replay_progress_seq FROM flags WHERE id = 1;
