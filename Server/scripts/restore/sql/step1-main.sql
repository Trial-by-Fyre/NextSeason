-- Runbook step 1 (main DB): fresh fence, so every writer that started before
-- maintenance fails its next batch.
UPDATE config SET value = '{{fence}}' WHERE key = 'fence';
