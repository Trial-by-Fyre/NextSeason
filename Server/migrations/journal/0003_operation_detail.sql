-- NextSeason V2 journal, Phase 2 (#25) follow-up review, H3: the operation's
-- outcome detail (security_ops.detail_json in the main DB), copied when the
-- row is finalized as committed. Replay uses it to tell accepted lookup
-- statuses from rejected ones; NULL means unknown (fail closed).
ALTER TABLE journal ADD COLUMN detail_json TEXT;
