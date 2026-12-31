-- Owner review 'applied' (Phase 2 §4.1, F10, R3): submit the reviewed
-- action as a new owner request with a fresh op_id. The Worker refuses it if a
-- later committed operation on the same subject exists (journal-side check)
-- or the subject is no longer in the expected state (effect conditions).
-- Repeating it with the same request_id changes nothing.
INSERT INTO owner_requests (request_id, op_id, action, subject, args_json, review_of_seq, requested_at, state)
SELECT '{{request_id}}', '{{new_op_id}}', action, subject, payload_json, seq, CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER), 'requested'
  FROM journal WHERE op_id = '{{op_id}}' AND outcome = 'uncertain' AND review_resolution = 'applied'
ON CONFLICT DO NOTHING;
SELECT request_id, op_id, state FROM owner_requests WHERE request_id = '{{request_id}}';
