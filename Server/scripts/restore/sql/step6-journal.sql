-- Runbook step 6 (journal DB): reset restore-detection marks to the restored
-- main database's values. Every statement is gated on the step (M4).
DELETE FROM canary
 WHERE (SELECT runbook_step FROM flags WHERE id = 1) = 5
   AND (SELECT runbook_restore_id FROM flags WHERE id = 1) = '{{restore_id}}';
INSERT INTO canary (name, high_water, at)
SELECT 'canary', {{canary}}, 0
 WHERE (SELECT runbook_step FROM flags WHERE id = 1) = 5
   AND (SELECT runbook_restore_id FROM flags WHERE id = 1) = '{{restore_id}}'
UNION ALL
SELECT 'events_seq', {{events_seq}}, 0
 WHERE (SELECT runbook_step FROM flags WHERE id = 1) = 5
   AND (SELECT runbook_restore_id FROM flags WHERE id = 1) = '{{restore_id}}';
UPDATE flags SET runbook_step = 6 WHERE id = 1 AND runbook_step = 5
   AND runbook_restore_id = '{{restore_id}}';
SELECT runbook_step FROM flags WHERE id = 1;
