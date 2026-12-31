-- Owner security operation request (journal DB), Phase 2 §3.7. One statement:
-- refused while maintenance is on or a runbook is open; re-running it with the
-- same request_id changes nothing. The Worker executes it (runOwnerRequests).
INSERT INTO owner_requests (request_id, op_id, action, subject, args_json, requested_at, state)
SELECT '{{request_id}}', '{{op_id}}', '{{action}}', '{{subject}}', '{{args_json}}', CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER), 'requested'
 WHERE (SELECT maintenance_mode FROM flags WHERE id = 1) = 0 AND (SELECT runbook_step FROM flags WHERE id = 1) = 0
ON CONFLICT DO NOTHING;
SELECT request_id, op_id, action, subject, state, result_json FROM owner_requests WHERE request_id = '{{request_id}}';
