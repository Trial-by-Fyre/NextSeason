-- Read-only (journal DB): the latest committed config_set per key, for the
-- step 5 check that the restored config matches it (Phase 2 §4.4).
SELECT j.subject, j.payload_json FROM journal j
 WHERE j.action = 'config_set' AND j.outcome = 'committed'
   AND j.seq = (SELECT MAX(seq) FROM journal k WHERE k.subject = j.subject AND k.action = 'config_set' AND k.outcome = 'committed');
