-- Runbook step 2 --already-restored (journal DB): the main DB was restored
-- outside the runbook (detected by the canary). Step 1's fence already stops
-- every writer, so no drain is needed. Pending rows can't be decided against
-- a rewound main DB: they become 'uncertain' for step 4 (design §2.7). So do
-- rows the resolver marked 'failed' since the last good canary run, because
-- it may have checked them against the already-rewound DB.
UPDATE journal SET outcome = 'uncertain'
 WHERE outcome = 'failed'
   AND resolved_at >= COALESCE((SELECT at FROM canary WHERE name = 'canary'), 0)
   AND (SELECT runbook_step FROM flags WHERE id = 1) = 1
   AND (SELECT runbook_restore_id FROM flags WHERE id = 1) = '{{restore_id}}'
   AND (SELECT drain_started_at FROM flags WHERE id = 1) IS NOT NULL;
UPDATE journal SET outcome = 'uncertain', resolved_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE outcome = 'pending'
   AND (SELECT runbook_step FROM flags WHERE id = 1) = 1
   AND (SELECT runbook_restore_id FROM flags WHERE id = 1) = '{{restore_id}}'
   AND (SELECT drain_started_at FROM flags WHERE id = 1) IS NOT NULL;
UPDATE flags SET runbook_step = 2, runbook_bookmark = '{{bookmark}}',
       runbook_updated_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE id = 1 AND runbook_step = 1 AND runbook_restore_id = '{{restore_id}}'
   AND drain_started_at IS NOT NULL;
SELECT runbook_step FROM flags WHERE id = 1;
