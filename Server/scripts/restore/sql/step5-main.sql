-- Runbook step 5 (main DB): fresh fence and the new epoch.
UPDATE config SET value = '{{fence}}' WHERE key = 'fence';
UPDATE config SET value = '{{epoch}}' WHERE key = 'epoch_mirror';
