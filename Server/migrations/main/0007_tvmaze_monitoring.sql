-- NextSeason V2 main database, Phase 3a (Issue #26): TVMaze monitoring.
-- Additive only. MotN tables follow in their own migration (3b).

-- When monitoring of this show last began for this installation. #27 may push
-- an event only if monitored_since <= the event's newsSince. NULL means "not
-- eligible for a push", never "always eligible". Not added_at, which comes
-- from the phone.
ALTER TABLE watchlist_associations ADD COLUMN monitored_since INTEGER;
-- 1 when this show would be monitored if it were valid. effective_monitoring
-- is 0 for every invalid show, so it can't decide the weekly recheck.
ALTER TABLE watchlist_associations ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0;
CREATE INDEX watchlist_eligible ON watchlist_associations (show_id) WHERE eligible = 1;
ALTER TABLE installations ADD COLUMN country_changed_at INTEGER;

UPDATE watchlist_associations
   SET eligible = 1,
       monitored_since = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE effective_monitoring = 1;
UPDATE installations
   SET country_changed_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
 WHERE country IS NOT NULL;

-- last_checked_at: last attempt, failures included.
-- last_validated_at: last complete response consistent with what is stored.
--   Every freshness rule uses this one.
-- revision: version of the meaning. write_seq: rises on every state write and
--   is what concurrent writers compare.
-- classifier_json: pending confirmations and occurrence counts, kept out of the
--   snapshot so they don't look like content changes.
ALTER TABLE provider_snapshots ADD COLUMN last_validated_at INTEGER;
ALTER TABLE provider_snapshots ADD COLUMN write_seq INTEGER NOT NULL DEFAULT 1;
ALTER TABLE provider_snapshots ADD COLUMN classifier_json TEXT NOT NULL DEFAULT '{}';

-- The provider version an index hint promised, and how often a check came back
-- older than that. reason: why the item is due (detection_log, fair shares).
ALTER TABLE work_items ADD COLUMN wanted_version INTEGER;
ALTER TABLE work_items ADD COLUMN wanted_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_items ADD COLUMN reason TEXT;

-- A 404 waiting to be checked against the full index.
ALTER TABLE shows ADD COLUMN waiting_404_at INTEGER;
CREATE INDEX shows_waiting_404 ON shows (waiting_404_at) WHERE waiting_404_at IS NOT NULL;

-- One runner per provider, and its outage breaker.
CREATE TABLE provider_state (
  provider TEXT PRIMARY KEY,
  lease_owner TEXT,
  lease_until INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,     -- consecutive provider-wide failures
  open_level INTEGER NOT NULL DEFAULT 0,   -- 0 = closed
  open_until INTEGER,
  opened_at INTEGER                        -- start of the current outage
) STRICT;
INSERT INTO provider_state (provider) VALUES ('tvmaze');

-- What was detected, when and why, for #29. Kept 400 days. No installations.
CREATE TABLE detection_log (
  id INTEGER PRIMARY KEY,
  show_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  reason TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider_time INTEGER,
  detected_at INTEGER NOT NULL,
  index_reported INTEGER                   -- NULL until the next index poll settles it; 0 = a miss
) STRICT;
CREATE INDEX detection_log_at ON detection_log (detected_at);
CREATE INDEX detection_log_open ON detection_log (provider)
  WHERE index_reported IS NULL AND provider_time IS NOT NULL;

UPDATE config SET value = '3' WHERE key = 'schema_version';
