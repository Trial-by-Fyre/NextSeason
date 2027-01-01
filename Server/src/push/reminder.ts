// The seven-day reminder (#27 §4). A season's history row says when it is due.
// The date always comes from the stored show, never from an event, so events
// handled in the wrong order can't set a wrong one.

import { mustCommit, readAll, type WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import { ROW_UUID } from "../demand";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const REMINDER = "season_reminder";
/** Only a date TVMaze confirmed this recently is worth a reminder. */
export const FRESH_FOR = 48 * HOUR;
/** A reminder that couldn't be made in time is still made this much later,
 *  and one that was made waits this long for fresh data. */
export const LATE_LIMIT = 3 * DAY;
export const REMINDER_PAGE = 1000;
/** A run sends at most 1,200 alerts, so more would only wait. */
const MAX_PER_RUN = 2 * REMINDER_PAGE;
const MAX_SEASONS = 40;

const DATE_ALERTS = `'season_scheduled','season_date_changed','season_date_withdrawn'`;
const H = "season_push_history";
const config = (key: string) => `CAST((SELECT value FROM config WHERE key = '${key}') AS INTEGER)`;

/** A season's premiere date as `premiereOf` finds it, or NULL. */
export const storedDate = (show: string, season: string) => `(SELECT COALESCE(
    (SELECT json_extract(s.value, '$.premiereDate') FROM json_each(p.snapshot_json, '$.seasons') s WHERE json_extract(s.value, '$.number') = ${season} LIMIT 1),
    json_extract(p.snapshot_json, '$.firstEpisodes."' || CAST(${season} AS INTEGER) || '".date'))
  FROM provider_snapshots p WHERE p.show_id = ${show} AND p.provider = 'tvmaze' AND p.scope = '' AND json_valid(p.snapshot_json))`;
const ownDate = storedDate(`${H}.show_id`, `${H}.season`);

/** When a history row's reminder is due: 17:00 UTC, seven days ahead, if the
 *  person was last told a date at least 21 days before that. NULL if there is
 *  none, if it is too late, or if the time lies before push was switched on or
 *  the database was restored (§7.1). */
const reminderAt = (date: string) => `(SELECT CASE WHEN ${H}.reminded_at IS NULL
      AND w.at >= ${H}.date_alert_at + ${config("reminder_gap_days")} * ${DAY}
      AND w.at >= MAX(${config("push_enabled_since")}, ${config("push_restored_at")})
      AND w.at > ${NOW_MS} - ${LATE_LIMIT} AND w.day > ${NOW_MS} THEN w.at END
  FROM (SELECT unixepoch(v.d || ' 17:00:00') * 1000 - ${config("reminder_lead_days")} * ${DAY} AS at, unixepoch(v.d) * 1000 AS day
          FROM (SELECT ${date} AS d) v) w)`;

/** After an event about a season's date, for everyone with a history of it.
 *  Only a withdrawal says that there is none. */
export function dateChanged(db: D1Database, where: string, showId: number, season: number, withdrawn: boolean): D1PreparedStatement {
  return db.prepare(
    `UPDATE ${H} SET reminder_at = ${reminderAt(storedDate("?1", "?2"))} WHERE show_id = ?1 AND season = ?2 AND reminding IS NULL
        AND (?3 = 1 OR ${storedDate("?1", "?2")} IS NOT NULL) AND ${where}`,
  ).bind(showId, season, withdrawn ? 1 : 0);
}

/** After a date alert (one of `kinds`) was submitted, for that person. */
export function dateTold(db: D1Database, where: string, deliveryId: string, kinds: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE ${H} SET reminder_at = ${reminderAt(ownDate)} WHERE reminding IS NULL AND ${ownDate} IS NOT NULL AND ${where}
      AND (installation_id, show_id, season) IN (SELECT installation_id, show_id, season FROM deliveries WHERE id = ?1 AND kind IN ${kinds})`,
  ).bind(deliveryId);
}

/** At a reminder's first accepted or unclear try: there is never another one.
 *  `applies` is a condition on the delivery `d`. */
export function reminded(db: D1Database, where: string, deliveryId: string, attemptId: string, applies: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE ${H} SET reminded_at = COALESCE(reminded_at, ${NOW_MS}), reminded_by = COALESCE(reminded_by, ?1), reminding = NULL, reminder_at = NULL
      WHERE (installation_id, show_id, season) IN (SELECT d.installation_id, d.show_id, d.season FROM deliveries d
              JOIN watchlist_associations a ON a.installation_id = d.installation_id AND a.show_id = d.show_id AND a.tracking_id = d.tracking_id
             WHERE d.id = ?1 AND d.kind = '${REMINDER}' AND ${applies}) AND ${where}`,
  ).bind(deliveryId, attemptId);
}

/** Rounds that ended without reaching Apple, however they ended. Only a date
 *  that isn't the one it was for starts another. While TVMaze shows no date at
 *  all, that isn't confirmed yet, so the old time stays. */
const closeRounds = (db: D1Database, where: string) => db.prepare(
  `UPDATE ${H} SET reminder_round = reminder_round + 1, reminding = NULL,
          reminder_at = (SELECT CASE WHEN n.reason IS NOT 'superseded' AND n.own = n.premiere_date THEN NULL
              ELSE ${reminderAt("COALESCE(n.own, n.premiere_date)")} END
            FROM (SELECT (SELECT d.reason FROM deliveries d WHERE d.id = ${H}.reminding) AS reason,
                         (SELECT d.premiere_date FROM deliveries d WHERE d.id = ${H}.reminding) AS premiere_date, ${ownDate} AS own) n)
    WHERE (installation_id, show_id, season) IN (SELECT h.installation_id, h.show_id, h.season FROM ${H} h WHERE h.reminding IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id = h.reminding AND d.state IN ('pending','submitting')) LIMIT ${REMINDER_PAGE}) AND ${where}`);

/** An event about the season's date whose alerts are still being created. Older
 *  ones than 30 days are never alerted. */
const dateEventWaiting = (show: string, season: string) => `EXISTS (SELECT 1 FROM events e JOIN outbox o ON o.kind = 'fanout' AND o.ref_key = CAST(e.seq AS TEXT)
  WHERE e.show_id = ${show} AND e.kind IN (${DATE_ALERTS}) AND json_extract(e.payload_json, '$.season') = ${season}
    AND e.detected_at > ${NOW_MS} - ${30 * DAY} AND o.state IN ('pending','leased','enqueued'))`;

/** A date alert of this season that is still to be created or sent. It says the
 *  same and more, so a reminder waits for it. `row` has the three columns. */
export const dateNewsWaiting = (row: string) => `(${dateEventWaiting(`${row}.show_id`, `${row}.season`)} OR ${dateAlertWaiting(row)})`;
const dateAlertWaiting = (row: string) => `EXISTS (SELECT 1 FROM deliveries o WHERE o.installation_id = ${row}.installation_id AND o.show_id = ${row}.show_id
  AND o.season = ${row}.season AND o.kind IN (${DATE_ALERTS}) AND o.state IN ('pending','submitting'))`;

/** Makes the reminders that are due, at most a little more than can be sent in
 *  a minute. The key has the association's tracking ID, so a show that was
 *  removed and saved again starts afresh. */
export async function createReminders(db: D1Database, ctx: WriteContext): Promise<number> {
  await mustCommit(db, ctx, (g) => [closeRounds(db, g.where)]);
  // Each season's date is read once, not for each of its followers.
  // Only seasons where something can be done now: a blocked one would be chosen
  // again in every run, and forty of them would keep all others waiting.
  const seasons = await readAll<{ show: number; season: number; date: string | null; at: number | null; seq: number; fresh: number }>(ctx, db.prepare(
    `SELECT q.show_id AS show, q.season, ${storedDate("q.show_id", "q.season")} AS date, p.write_seq AS seq,
            COALESCE(p.last_validated_at, 0) > ${NOW_MS} - ${FRESH_FOR} AS fresh,
            CASE WHEN json_valid(p.snapshot_json) AND json_extract(p.snapshot_json, '$.firstEpisodes."' || q.season || '".date') = ${storedDate("q.show_id", "q.season")}
              THEN json_extract(p.snapshot_json, '$.firstEpisodes."' || q.season || '".at') END AS at
       FROM (SELECT show_id, season, MIN(reminder_at) AS oldest FROM ${H} WHERE reminder_at <= ${NOW_MS} GROUP BY show_id, season) q
       JOIN provider_snapshots p ON p.show_id = q.show_id AND p.provider = 'tvmaze' AND p.scope = ''
      WHERE ${config("reminder_enabled")} = 1
        -- A new date whose alerts are still being created comes first.
        AND NOT ${dateEventWaiting("q.show_id", "q.season")}
        AND (q.oldest <= ${NOW_MS} - ${LATE_LIMIT} OR (fresh AND date IS NOT NULL AND EXISTS (
             SELECT 1 FROM ${H} h JOIN watchlist_associations a ON a.installation_id = h.installation_id AND a.show_id = h.show_id AND a.tracking_id IS NOT NULL
              WHERE h.show_id = q.show_id AND h.season = q.season AND h.reminder_at <= ${NOW_MS} AND h.reminding IS NULL AND NOT ${dateAlertWaiting("h")})))
      ORDER BY date LIMIT ${MAX_SEASONS}`));
  const key = `'r:' || a.tracking_id || ':S' || h.season || ':' || h.reminder_round`;
  let made = 0;
  for (const s of seasons) {
    for (let more = true; more && made < MAX_PER_RUN;) {
      const results = await mustCommit(db, ctx, (g) => {
        const same = `(SELECT write_seq FROM provider_snapshots WHERE show_id = ?1 AND provider = 'tvmaze' AND scope = '') = ?3 AND ${g.where}`;
        const mine = `h.show_id = ?1 AND h.season = ?2 AND h.reminder_at <= ${NOW_MS} AND h.reminding IS NULL`;
        const step = (sql: string, ...more: unknown[]) => db.prepare(sql).bind(s.show, s.season, s.seq, ...more);
        return [
          // The date may have moved, or it may be too late by now. Without a date
          // it waits like stale data, since only an event confirms a withdrawal.
          step(`UPDATE ${H} SET reminder_at = CASE WHEN ?4 IS NULL THEN NULL ELSE ${reminderAt("?4")} END
                 WHERE show_id = ?1 AND season = ?2 AND reminder_at <= ${NOW_MS}
                   AND CASE WHEN ?4 IS NULL THEN reminder_at <= ${NOW_MS} - ${LATE_LIMIT} ELSE reminder_at IS NOT ${reminderAt("?4")} END AND ${same}`, s.date),
          // The last check before sending decides the rest.
          step(`INSERT INTO deliveries (id, installation_id, alert_key, show_id, season, kind, tracking_id, premiere_date, state, due_at, expires_at, created_at, updated_at)
                SELECT ${ROW_UUID}, h.installation_id, ${key}, h.show_id, h.season, '${REMINDER}', a.tracking_id, ?4, 'pending', ${NOW_MS},
                       MIN(unixepoch(?4) * 1000, COALESCE(?6, unixepoch(?4) * 1000)), ${NOW_MS}, ${NOW_MS}
                  FROM ${H} h JOIN watchlist_associations a ON a.installation_id = h.installation_id AND a.show_id = h.show_id
                 WHERE ${mine} AND ?4 IS NOT NULL AND ?5 = 1 AND a.tracking_id IS NOT NULL AND NOT ${dateAlertWaiting("h")} AND NOT ${dateEventWaiting("?1", "?2")}
                   AND ${config("reminder_enabled")} = 1 AND ${same}
                 LIMIT ${REMINDER_PAGE}
                ON CONFLICT (installation_id, alert_key) DO NOTHING`, s.date, s.fresh, s.at),
          step(`UPDATE ${H} SET reminder_at = NULL, reminding = (SELECT d.id FROM deliveries d WHERE d.installation_id = ${H}.installation_id AND d.alert_key = (
                    SELECT 'r:' || a.tracking_id || ':S' || ${H}.season || ':' || ${H}.reminder_round FROM watchlist_associations a
                     WHERE a.installation_id = ${H}.installation_id AND a.show_id = ${H}.show_id))
                 WHERE (installation_id, show_id, season) IN (SELECT h.installation_id, h.show_id, h.season FROM ${H} h
                    JOIN watchlist_associations a ON a.installation_id = h.installation_id AND a.show_id = h.show_id
                    JOIN deliveries d ON d.installation_id = h.installation_id AND d.alert_key = ${key} WHERE ${mine}) AND ${same}`),
        ];
      });
      made += results[1]!.meta.changes;
      more = results[1]!.meta.changes === REMINDER_PAGE;
    }
  }
  return made;
}
