-- Owner review of one 'uncertain' journal row (design §2.7). Records what was
-- decided; the row's 90-day retention starts now. Run with the owner's
-- approval: wrangler d1 execute <journal> --remote --file (after rendering).
UPDATE journal SET reviewed_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER),
       review_resolution = '{{resolution}}'
 WHERE op_id = '{{op_id}}' AND outcome = 'uncertain' AND reviewed_at IS NULL;
SELECT op_id, outcome, reviewed_at, review_resolution FROM journal WHERE op_id = '{{op_id}}';
