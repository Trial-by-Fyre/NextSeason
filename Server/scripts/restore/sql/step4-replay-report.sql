-- Read-only (journal DB): the replay report for this restore, in seq order,
-- with the current replay state as the last statement.
SELECT seq, op_id, subject, action, result FROM replay_report WHERE restore_id = '{{restore_id}}' ORDER BY seq;
SELECT replay_state, replay_restore_id, replay_progress_seq,
       (SELECT COUNT(*) FROM replay_report WHERE restore_id = '{{restore_id}}' AND result = 'not_applied_uncertain') AS not_applied
  FROM flags WHERE id = 1;
