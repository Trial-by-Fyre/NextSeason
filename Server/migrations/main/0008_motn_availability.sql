-- NextSeason V2 main database, Phase 3b (Issue #26): MotN availability.
-- Additive only. No table here holds an installation ID.

-- correction_epoch: rises when the owner lowers the count (quota-correct). A
--   reservation needs the journal checkpoint's epoch to match.
-- provider_used_seen: highest X-Quota-Used in this period.
-- counted_at_seen: our own count when that figure was read, to notice use that our
--   calls don't explain.
-- confirmed_at: a reply confirmed this period's reset date. Until then only one
--   call may be made.
-- reading_since: a call was started and its reply's count hasn't been dealt with.
--   No further call for an hour, whatever went wrong.
-- recovering: the call before was never dealt with, so only a reply with a valid
--   count for this period ends the wait.
-- unsaved_used: MotN's count, when the journal couldn't be written. No call until it is.
ALTER TABLE quota_buckets ADD COLUMN correction_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quota_buckets ADD COLUMN provider_used_seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quota_buckets ADD COLUMN counted_at_seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quota_buckets ADD COLUMN confirmed_at INTEGER;
ALTER TABLE quota_buckets ADD COLUMN reading_since INTEGER;
ALTER TABLE quota_buckets ADD COLUMN recovering INTEGER NOT NULL DEFAULT 0 CHECK (recovering IN (0, 1));
ALTER TABLE quota_buckets ADD COLUMN unsaved_used INTEGER;

-- activated_at: when this backend took over the MotN account. NULL: it may not
--   call. stopped_reason: calls stopped until the owner switches MotN on again,
--   which sets resumed_at. restored_activation: activated_at before a restore,
--   while MotN waits for the owner to confirm its usage.
ALTER TABLE provider_state ADD COLUMN activated_at INTEGER;
ALTER TABLE provider_state ADD COLUMN stopped_reason TEXT;
ALTER TABLE provider_state ADD COLUMN restored_activation INTEGER;
ALTER TABLE provider_state ADD COLUMN stopped_at INTEGER;
ALTER TABLE provider_state ADD COLUMN resumed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE provider_state ADD COLUMN bad_headers INTEGER NOT NULL DEFAULT 0;
INSERT INTO provider_state (provider) VALUES ('motn');

-- When each show is next worth one of the month's lookups (design §4.6).
CREATE TABLE motn_shows (
  show_id INTEGER PRIMARY KEY,
  lookup_id TEXT,                          -- IMDb ID, or the owner's own match; NULL = can't be looked up
  motn_id TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','ok','not_found','mismatch','duplicate')),
  interval_ms INTEGER NOT NULL,
  premiere_at INTEGER,                     -- nearest or most recent premiere
  due_at INTEGER,                          -- a moment that needs a lookup whatever the interval
  asked_at INTEGER,                        -- last definite answer
  first_asked_at INTEGER,                  -- first attempt, for the daily share of new shows
  attempts INTEGER NOT NULL DEFAULT 0,
  unanswered INTEGER NOT NULL DEFAULT 0,   -- calls in a row that MotN itself failed on
  backoff_until INTEGER,
  tv_revision INTEGER,                     -- TVMaze snapshot revision the plan is based on
  planned_at INTEGER NOT NULL
) STRICT;
CREATE INDEX motn_shows_motn_id ON motn_shows (motn_id) WHERE motn_id IS NOT NULL;

-- Which shows have, or had until confirmed otherwise, a service in a country.
-- The mass-loss check counts these across shows (§4.5).
CREATE TABLE motn_presence (
  country TEXT NOT NULL,
  service TEXT NOT NULL,
  show_id INTEGER NOT NULL,
  negative_since INTEGER,
  removal_ready_at INTEGER,                -- latest negative that is 24 hours after the first
  last_seen_at INTEGER,                    -- while negative: when the service was last seen for the show
  PRIMARY KEY (country, service, show_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX motn_presence_show ON motn_presence (show_id);
CREATE INDEX motn_presence_pending ON motn_presence (country, service) WHERE negative_since IS NOT NULL;

-- MotN's own list of services per country, fetched weekly.
CREATE TABLE motn_services (
  country TEXT NOT NULL,
  service TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (country, service)
) STRICT, WITHOUT ROWID;

-- Removals held back because many shows lost a service at once.
CREATE TABLE motn_freezes (
  country TEXT NOT NULL,
  service TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  resolution TEXT CHECK (resolution IN ('returned','confirmed')),
  PRIMARY KEY (country, service, started_at)
) STRICT, WITHOUT ROWID;

-- The owner's answers. country '*' means everywhere.
CREATE TABLE motn_aliases (
  country TEXT NOT NULL,
  old_service TEXT NOT NULL,
  new_service TEXT NOT NULL,
  approved INTEGER NOT NULL CHECK (approved IN (0, 1)),
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (country, old_service, new_service)
) STRICT, WITHOUT ROWID;
CREATE TABLE motn_show_matches (
  show_id INTEGER PRIMARY KEY,
  lookup_id TEXT NOT NULL                  -- MotN's own ID, or an IMDb ID
) STRICT;
CREATE TABLE motn_season_matches (
  show_id INTEGER NOT NULL,
  title TEXT NOT NULL,                     -- MotN's season title
  season INTEGER NOT NULL,                 -- TVMaze's season number
  PRIMARY KEY (show_id, title)
) STRICT, WITHOUT ROWID;

INSERT INTO config (key, value) VALUES
  ('motn_hard_limit', '1000'), ('motn_planning_limit', '800'), ('motn_provisional_limit', '80');
UPDATE config SET value = '4' WHERE key = 'schema_version';
