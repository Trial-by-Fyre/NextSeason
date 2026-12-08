CREATE TABLE observations (
  show_id INTEGER PRIMARY KEY,
  provider_updated_at INTEGER NOT NULL,
  observed_at INTEGER NOT NULL
);

CREATE TABLE change_events (
  event_id TEXT PRIMARY KEY,
  show_id INTEGER NOT NULL,
  provider_updated_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  queued_at INTEGER,
  processed_at INTEGER,
  dead_lettered_at INTEGER,
  successful_attempt INTEGER,
  simulation TEXT NOT NULL DEFAULT 'none'
    CHECK (simulation IN ('none', 'transient', 'permanent')),
  UNIQUE (show_id, provider_updated_at)
);

CREATE INDEX pending_dispatch ON change_events (recorded_at, event_id)
  WHERE queued_at IS NULL AND processed_at IS NULL AND dead_lettered_at IS NULL;

-- A new observation establishes the baseline. An advancing timestamp records
-- a synthetic event in the same transaction as the baseline update.
CREATE TRIGGER record_update AFTER UPDATE OF provider_updated_at ON observations
WHEN NEW.provider_updated_at > OLD.provider_updated_at
BEGIN
  INSERT INTO change_events (event_id, show_id, provider_updated_at, recorded_at)
  VALUES (NEW.show_id || ':' || NEW.provider_updated_at,
          NEW.show_id, NEW.provider_updated_at, NEW.observed_at);
END;
