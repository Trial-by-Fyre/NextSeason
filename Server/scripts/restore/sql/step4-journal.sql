-- Runbook step 4 (journal DB): recorded only after the owner confirms the
-- replay job finished for this restore (--replayed).
UPDATE flags SET runbook_step = 4 WHERE id = 1 AND runbook_step = 3
   AND runbook_restore_id = '{{restore_id}}'
   AND replay_state = 'done' AND replay_restore_id = '{{restore_id}}';
SELECT runbook_step FROM flags WHERE id = 1;
