-- Runbook step 5 (main DB), Phase 2 §4.4: refresh every linked subscription
-- from Apple, open the 24-hour no-downgrade window, and re-project every
-- installation that isn't deleted.
INSERT INTO apple_lookups (original_transaction_id, fetched_at, refresh_required)
SELECT DISTINCT entitlement_id, 0, 1 FROM entitlement_links WHERE entitlement_kind = 'subscription'
ON CONFLICT (original_transaction_id) DO UPDATE SET refresh_required = 1, fetched_at = 0;
INSERT INTO config (key, value) VALUES ('restore_refresh_until', CAST(CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) + 86400000 AS TEXT))
ON CONFLICT (key) DO UPDATE SET value = excluded.value;
UPDATE installations SET projection_due_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) WHERE status <> 'deleted';
SELECT value AS restore_refresh_until FROM config WHERE key = 'restore_refresh_until';
