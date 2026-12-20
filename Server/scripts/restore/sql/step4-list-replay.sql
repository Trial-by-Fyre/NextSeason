-- Runbook step 4 (journal DB): the rows the replay job will consider, in seq
-- order (Phase 2 §4.3, F3). Selected by when each operation was LAST applied
-- (live or by an earlier replay), not when it first happened, so a repeated
-- restore can't miss one; every unreviewed uncertain row is listed whatever
-- its age. replayOperation skips any op_id the restored main DB already has.
SELECT seq, op_id, at, last_applied_at, subject, action, outcome, payload_json, credential_generation
  FROM journal
 WHERE (outcome = 'committed' AND last_applied_at >= CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) - 31 * 86400000)
    OR (outcome = 'uncertain' AND reviewed_at IS NULL)
 ORDER BY seq;
