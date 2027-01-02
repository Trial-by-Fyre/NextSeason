// The made-up data of validation/drill-p4.mjs, as SQL. Tokens that begin with
// 00ea stand for the real test phone, those with 00d1 for made-up phones.

export const REAL = "00ea", MADE_UP = "00d1";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const lit = (v) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const date = (ms) => new Date(ms).toISOString().slice(0, 10);

export const journalTables = (realLeft) => `
  CREATE TABLE drill_push (real_left INTEGER, standin_ms INTEGER);
  CREATE TABLE drill_runs (at INTEGER, scheduled INTEGER, ms INTEGER, requests INTEGER, queries INTEGER, real TEXT);
  INSERT INTO drill_push VALUES (${realLeft}, 100)`;

/** Push on for everybody, and both providers off: no show is looked up. */
export const settings = `
  UPDATE config SET value = '1' WHERE key IN ('push_enabled', 'push_enabled_since', 'dispatch_enabled');
  UPDATE config SET value = '100' WHERE key = 'push_rollout_percent';
  UPDATE config SET value = '0' WHERE key IN ('tvmaze_enabled', 'motn_enabled')`;

/** seasons: [number, date or null, start time or null] */
export function show(id, name, seasons, now) {
  const snapshot = {
    name, status: "Running", imdb: null, nextEpisode: null, derived: { kind: "returning" },
    broadcaster: { kind: "network", id: 1, name: "Drill TV", country: "US", timezone: "America/New_York" },
    seasons: seasons.map(([number, premiereDate]) => ({ number, premiereDate, endDate: null })),
    firstEpisodes: Object.fromEntries(seasons.filter(([, d, at]) => d && at).map(([n, d, at]) => [n, { date: d, at }])),
  };
  return `INSERT INTO shows (id, validation, created_at, admitted_at) VALUES (${id}, 'valid', ${now}, ${now});
    INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, snapshot_hash, revision, observed_at, last_good_at,
      last_checked_at, last_validated_at, write_seq) VALUES (${id}, 'tvmaze', '', 1, ${lit(JSON.stringify(snapshot))}, 'h', 1, ${now}, ${now}, ${now}, ${now}, 1)`;
}

/** `count` phones that follow one show. */
export function followers(showId, count, prefix, now) {
  const mine = `key_id LIKE 'drill-${showId}-%'`;
  return `INSERT INTO installations (id, status, class, attestation_state, environment, key_id, credential_verifier, credential_generation,
      created_at, last_contact_at, projection_token, country, country_changed_at)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}), r AS MATERIALIZED (SELECT i, lower(hex(randomblob(16))) AS h FROM n)
    SELECT substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-8' || substr(h, 18, 3) || '-' || substr(h, 21, 12),
      'active', 'development', 'verified', 'dev', 'drill-${showId}-' || i, 'drill-' || h, 1, ${now}, ${now}, 'seed', 'US', 0 FROM r;
  INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, eligible, monitored_since, tracking_id, monitoring_id)
    SELECT id, ${showId}, 'active', ${now}, 0, 0, 1, 1, 1, lower(hex(randomblob(16))), lower(hex(randomblob(16))) FROM installations WHERE ${mine};
  INSERT INTO apns_tokens (installation_id, token, token_hash, token_version, authorization_status, updated_at, registration_id)
    SELECT id, '${prefix}' || printf('%060x', ${showId * 1_000_000} + CAST(substr(key_id, ${`drill-${showId}-`.length + 1}) AS INTEGER)), lower(hex(randomblob(32))),
      lower(hex(randomblob(16))), 'authorized', ${now}, lower(hex(randomblob(16))) FROM installations WHERE ${mine}`;
}

/** An event with its outbox row, as the provider Worker records them. */
export function event(key, showId, name, kind, [season, premiereDate, premiereAt], now) {
  const payload = {
    alert: true, newsSince: now, season, premiereDate, premiereAt, showName: name, broadcaster: null,
    ...(kind === "season_premiering" ? { expiresAt: premiereAt } : {}),
  };
  return `INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard)
      VALUES (${lit(key)}, ${showId}, ${lit(kind)}, NULL, ${lit(JSON.stringify(payload))}, ${now}, 'drill');
    INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at)
      SELECT ${lit(crypto.randomUUID())}, 'fanout', CAST(seq AS TEXT), 'pending', ${now}, ${now} FROM events WHERE event_key = ${lit(key)}`;
}

/** Seasons a month and more ahead, without a time. */
export const ahead = (numbers, now) => numbers.map((n) => [n, date(now + (30 + n) * DAY), null]);
/** A premiere in 80 minutes. */
export const soon = (now) => [2, date(now + 80 * 60_000), now + 80 * 60_000];

/** One person who follows `ids`, with MotN data for 40 countries. `offers`: how
 *  many each country has; 8 make about 110 KB per show, 75 about 1 MB. */
export function watcher(id, verifier, ids, now) {
  return `INSERT INTO installations (id, status, class, attestation_state, environment, key_id, credential_verifier, credential_generation,
      created_at, last_contact_at, projection_token, country, country_changed_at)
    VALUES (${lit(id)}, 'active', 'development', 'verified', 'dev', 'drill-watcher', ${lit(verifier)}, 1, ${now}, ${now}, 'seed', 'US', 0);
  INSERT INTO shows (id, validation, created_at, admitted_at) SELECT value, 'valid', ${now}, ${now} FROM json_each('${JSON.stringify(ids)}');
  INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, eligible, monitored_since, tracking_id, monitoring_id)
    SELECT ${lit(id)}, value, 'active', ${now}, key, 0, 1, 1, 1, lower(hex(randomblob(16))), lower(hex(randomblob(16))) FROM json_each('${JSON.stringify(ids)}');
  INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, snapshot_hash, revision, observed_at, last_good_at, last_checked_at, last_validated_at, write_seq)
    SELECT value, 'tvmaze', '', 1, ${lit(JSON.stringify({
      name: "Drill", status: "Running", imdb: null, nextEpisode: null, derived: { kind: "returning" }, broadcaster: null, firstEpisodes: {},
      seasons: Array.from({ length: 12 }, (_, i) => ({ number: i + 1, premiereDate: `${2010 + i}-01-01`, endDate: null })),
    }))}, 'h', 1, ${now}, ${now}, ${now}, ${now}, 1 FROM json_each('${JSON.stringify(ids)}')`;
}
export function availability(ids, offers, now) {
  return `INSERT OR REPLACE INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, snapshot_hash, revision, observed_at, last_good_at, last_checked_at, last_validated_at, write_seq)
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 99),
      list AS MATERIALIZED (SELECT json_group_array('service' || i || '|subscription|') AS j FROM n WHERE i < ${offers}),
      countries AS MATERIALIZED (SELECT json_group_object(CASE i WHEN 0 THEN 'US' ELSE char(65 + i % 26, 65 + i / 26) END, json((SELECT j FROM list))) AS j FROM n WHERE i < 40),
      whole AS MATERIALIZED (SELECT json_object('motnId', 'drill', 'seasons', json_group_object(CAST(i AS TEXT), json_object('title', 'S' || i, 'offers', json((SELECT j FROM countries))))) AS j
        FROM n WHERE i BETWEEN 1 AND 12)
    SELECT value, 'motn', '', 1, (SELECT j FROM whole), 'h', 1, ${now}, ${now}, ${now}, ${now}, 1 FROM json_each('${JSON.stringify(ids)}')`;
}
/** `each` quiet events for every show. */
export const history = (ids, each, now) => `INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard)
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${each})
  SELECT 'drill-history:' || value || ':' || i, value, 'season_date_changed', NULL,
    '{"alert":false,"newsSince":1,"season":12,"premiereDate":"2021-01-01","premiereAt":null,"previousDate":"2020-12-31","showName":"Drill"}', ${now}, 'drill'
  FROM json_each('${JSON.stringify(ids)}'), n`;
