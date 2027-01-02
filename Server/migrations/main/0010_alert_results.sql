-- NextSeason V2 main database, Phase 5a (Issue #28): which events an alert named,
-- so that reconcile can tell the app which ones it needn't announce itself.
-- Only adds columns. JSON lists of event seqs; NULL: no evidence, never covered.

-- named_seqs: what this try's message names. Written before the request.
ALTER TABLE delivery_attempts ADD COLUMN named_seqs TEXT;
-- covered_seqs: what the accepted tries named. Only grows, because the phone drops
-- its own alert for good. Kept here because tries are deleted before deliveries.
ALTER TABLE deliveries ADD COLUMN covered_seqs TEXT;
-- skipped_seqs: what the message would have named, had we not left it out on purpose.
ALTER TABLE deliveries ADD COLUMN skipped_seqs TEXT;

UPDATE config SET value = '6' WHERE key = 'schema_version';
