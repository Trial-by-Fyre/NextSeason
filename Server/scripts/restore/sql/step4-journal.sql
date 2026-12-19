UPDATE flags SET runbook_step = 4 WHERE id = 1 AND runbook_step IN (2, 3)
   AND runbook_restore_id = '{{restore_id}}';
SELECT runbook_step FROM flags WHERE id = 1;
