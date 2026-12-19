-- Runbook step 4 (journal DB): committed and uncertain rows to replay, in seq
-- order, from the restore point minus 10 minutes. Replay skips any op_id the
-- restored main DB already has (replayOperation); handlers arrive with #25.
SELECT seq, op_id, at, subject, action, outcome, payload_json, credential_generation
  FROM journal INDEXED BY journal_at WHERE outcome IN ('committed', 'uncertain') AND at >= {{restore_point_ms}} - 600000
 ORDER BY seq;
