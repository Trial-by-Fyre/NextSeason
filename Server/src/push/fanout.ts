// Who gets an alert (#27 §2.2). The handler creates deliveries in pages, each
// one statement that picks qualifying installations without this alert. The
// rows themselves are the progress, so an interrupted run simply continues.

import { mustCommit } from "../db/guarded";
import { NOW_MS, sqlId } from "../db/sql";
import { inRolloutSql, LIVE, ROW_UUID } from "../demand";
import { PermanentError, type Handler } from "../outbox";
import { dateChanged } from "./reminder";
import { alertClose, DATE_KINDS, type EventPayload, premiereIn } from "./rules";

const DAY = 86_400_000;
export const PAGE = 1000;
/** News older than this is never pushed. */
export const MAX_AGE = 30 * DAY;

const config = (key: string) => `(SELECT value FROM config WHERE key = '${key}')`;

/** An enabled token. `t` is the apns_tokens row. */
export const USABLE_TOKEN = `t.authorization_status NOT IN ('denied','notDetermined') AND t.disabled_version IS NOT t.token_version`;

/** When an alert is no longer worth showing (§3.9). */
export function expiryOf(kind: string, payload: EventPayload, detectedAt: number): number {
  const limit = detectedAt + MAX_AGE;
  const premiere = premiereIn(payload);
  if (kind === "season_airing") return detectedAt + 7 * DAY;
  if (["season_premiering", "season_scheduled", "season_date_changed"].includes(kind) && premiere) {
    return Math.min(alertClose(premiere), limit);
  }
  return limit;
}

/** Sent first, and never held back by the daily limit. */
export const isPremiereAlert = (kind: string, payload: EventPayload) => kind === "season_premiering" || payload.replacesPremiere === true;

export const fanout: Handler = async ({ db }, ctx, row) => {
  const event = await db.prepare(`SELECT seq, show_id, kind, country, payload_json, detected_at, ${NOW_MS} AS now FROM events WHERE seq = ?`)
    .bind(Number(row.ref_key))
    .first<{ seq: number; show_id: number; kind: string; country: string | null; payload_json: string; detected_at: number; now: number }>();
  if (!event) throw new PermanentError("no_event");
  const payload = JSON.parse(event.payload_json) as EventPayload;
  // Reminders follow every change of the date, whoever is told about it, but
  // only once the alerts exist, because a reminder waits for those.
  const reminders = (where: string) => DATE_KINDS.includes(event.kind) && payload.season !== null
    ? [dateChanged(db, where, event.show_id, payload.season, event.kind === "season_date_withdrawn")] : [];
  if (payload.alert !== true) return reminders;
  const expiresAt = expiryOf(event.kind, payload, event.detected_at);
  if (expiresAt <= event.now || event.detected_at <= event.now - MAX_AGE) return reminders;

  // Seasons announced together are one alert. Each person gets it for the
  // members that are news to them, whichever member's row runs first.
  let members: [seq: number, newsSince: number][] = [[event.seq, payload.newsSince]];
  if (payload.groupKey) {
    const { results } = await db.prepare(
      `SELECT seq, json_extract(payload_json, '$.newsSince') AS since FROM events
        WHERE show_id = ?1 AND kind = ?2 AND json_extract(payload_json, '$.groupKey') = ?3 AND json_extract(payload_json, '$.alert') = 1`,
    ).bind(event.show_id, event.kind, payload.groupKey).all<{ seq: number; since: number }>();
    members = results.map((r) => [r.seq, r.since]);
  }

  const page = (where: string) => db.prepare(
    `INSERT INTO deliveries (id, installation_id, alert_key, event_seq, show_id, season, kind, country, tracking_id, premiere,
       state, due_at, expires_at, created_at, updated_at)
     SELECT ${ROW_UUID}, q.installation_id, ?1, q.first, ?2, ?3, ?4, ?5, q.tracking_id, ?6, 'pending', ${NOW_MS}, ?7, ${NOW_MS}, ${NOW_MS}
       FROM (SELECT a.installation_id, a.tracking_id,
                    (SELECT MIN(json_extract(value, '$[0]')) FROM json_each(?8) WHERE json_extract(value, '$[1]') >= a.monitored_since) AS first
               FROM watchlist_associations a
               JOIN installations i ON i.id = a.installation_id
               JOIN apns_tokens t ON t.installation_id = a.installation_id
              WHERE a.show_id = ?2 AND a.effective_monitoring = 1 AND a.tracking_id IS NOT NULL AND first IS NOT NULL
                AND (?5 IS NULL OR (i.country = ?5 AND i.country_changed_at <= ?9))
                AND ${LIVE} AND ${inRolloutSql("i.id")} AND ${USABLE_TOKEN}
                AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.installation_id = a.installation_id AND d.alert_key = ?1)
              ORDER BY a.installation_id LIMIT ${PAGE}) q
      WHERE ${config("push_enabled")} = '1' AND ?10 >= CAST(${config("push_enabled_since")} AS INTEGER) AND ${where}
     ON CONFLICT (installation_id, alert_key) DO NOTHING`,
  ).bind(
    payload.groupKey ? `g:${payload.groupKey}` : `e:${event.seq}`, event.show_id, payload.season, event.kind, event.country,
    isPremiereAlert(event.kind, payload) ? 1 : 0, expiresAt, JSON.stringify(members), payload.newsSince, event.detected_at,
  );
  const holdsRun = `EXISTS (SELECT 1 FROM outbox WHERE id = ${sqlId(row.id)} AND run_owner = ${sqlId(ctx.owner)} AND run_until > ${NOW_MS})`;
  for (;;) {
    const [result] = await mustCommit(db, ctx, (g) => [page(`${g.where} AND ${holdsRun}`)]);
    if (result!.meta.changes < PAGE) break;
  }
  // Once more together with `done`, for anyone who came to qualify meanwhile.
  return (condition) => [page(condition), ...reminders(condition)];
};
