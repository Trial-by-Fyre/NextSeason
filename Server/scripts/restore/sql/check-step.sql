-- Read-only (journal DB): where the runbook is. Every step checks this
-- before touching either database (M4).
SELECT runbook_step, runbook_restore_id, runbook_bookmark, maintenance_mode FROM flags WHERE id = 1;
