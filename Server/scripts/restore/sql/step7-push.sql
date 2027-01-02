-- Runbook step 7 (main DB), only if something was restored: providers report the
-- lost period again as new. News from before this moment stays in the app, and
-- alerts for premieres still ahead are sent (#27 §7.1, D27-5).
INSERT INTO config (key, value)
VALUES ('push_restored_at', CAST(CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) AS TEXT))
ON CONFLICT (key) DO UPDATE SET value = excluded.value;
