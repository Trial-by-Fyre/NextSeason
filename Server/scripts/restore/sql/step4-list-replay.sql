-- Runbook step 4 (journal DB): committed and uncertain rows to replay, in seq
-- order. Not limited by the requested restore time, because a timestamp's
-- bookmark can land minutes earlier (hosted drill): every row inside the
-- 30-day Time Travel window is listed, and replayOperation skips any op_id the
-- restored main DB already has (security_ops is kept 40 days).
SELECT seq, op_id, at, subject, action, outcome, payload_json, credential_generation
  FROM journal INDEXED BY journal_at WHERE outcome IN ('committed', 'uncertain')
   AND at >= CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) - 31 * 86400000
 ORDER BY seq;
