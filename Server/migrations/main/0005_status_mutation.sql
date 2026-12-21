-- NextSeason V2 main database, Phase 2 (#25) final review points. Additive only.
-- H3: a per-statement marker written by the status upsert when it applies,
-- so a journaled merge records whether its own update was accepted, not
-- merely whether an equal row exists.
ALTER TABLE sub_status ADD COLUMN status_mutation TEXT;
