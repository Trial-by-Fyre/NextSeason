// Who needs a show watched (#26 §2.1). One definition, used wherever work is
// chosen and again right before each request.

import { guardedBatch, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";

/** An installation that monitors at query time. `i` is the installations row. */
export const LIVE = `(i.status = 'active' OR (i.status = 'provisional' AND i.provisional_expires_at > ${NOW_MS}
  AND (SELECT value FROM config WHERE key = 'provisional_enabled') = '1'))`;

/** True for a fixed share of installations, chosen by their random ID, so
 *  raising `push_rollout_percent` only adds people (#27 §2.3). */
export const inRolloutSql = (id: string, percent = `(SELECT CAST(value AS REAL) FROM config WHERE key = 'push_rollout_percent')`) =>
  `(((${[1, 2, 3, 4].map((n) => `(instr('0123456789abcdef', substr(${id}, ${n}, 1)) - 1) * ${16 ** (4 - n)}`).join(" + ")}) * 100.0 / 65536) < ${percent})`;
export const inRollout = (id: string, percent: number) => Number.parseInt(id.slice(0, 4), 16) * 100 / 65536 < percent;

/** Valid or new shows somebody monitors, and invalid ones somebody would
 *  monitor were they valid (their weekly recheck). `showId` is a SQL expression. */
export const wantedSql = (showId: string) => `EXISTS (
  SELECT 1 FROM shows s JOIN watchlist_associations a ON a.show_id = s.id AND a.eligible = 1
    JOIN installations i ON i.id = a.installation_id
   WHERE s.id = ${showId} AND s.admitted_at IS NOT NULL AND ${LIVE}
     AND (a.effective_monitoring = 1 OR s.validation = 'invalid'))`;

/** An attested installation monitors the show, so its lookups aren't provisional. */
export const normalSql = (showId: string) => `EXISTS (
  SELECT 1 FROM watchlist_associations a JOIN installations i ON i.id = a.installation_id
   WHERE a.show_id = ${showId} AND a.effective_monitoring = 1 AND i.status = 'active')`;

/** A random ID in the UUID shape sqlId() accepts, one per row. */
export const ROW_UUID = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' ||
  hex(randomblob(2)) || '-' || hex(randomblob(6)))`;

export const DETAIL_KIND = "tvmaze_detail";
export const CALENDAR_KIND = "tvmaze_calendar";

/** Creates missing work, removes work nobody wants, and makes a show due now
 *  when someone began monitoring it after its last check. */
export async function syncDemand(db: D1Database, ctx: WriteContext): Promise<void> {
  const insert = (kind: string, condition: string) => (where: string) => db.prepare(
    `INSERT INTO work_items (id, kind, show_id, scope, due_at, priority, reason, state, created_at)
     SELECT ${ROW_UUID}, '${kind}', sh.id, '', ${NOW_MS}, 1, 'new', 'idle', ${NOW_MS} FROM shows sh
      WHERE sh.admitted_at IS NOT NULL AND ${condition}
        AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.kind = '${kind}' AND w.show_id = sh.id AND w.scope = '')
        AND ${wantedSql("sh.id")} AND ${where}
     ON CONFLICT (kind, show_id, scope) DO NOTHING`,
  );
  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `DELETE FROM work_items WHERE kind IN ('${DETAIL_KIND}', '${CALENDAR_KIND}') AND state <> 'leased'
          AND NOT ${wantedSql("work_items.show_id")} AND ${g.where}`,
    ),
    insert(DETAIL_KIND, "1")(g.where),
    insert(CALENDAR_KIND, `EXISTS (SELECT 1 FROM provider_snapshots p
      WHERE p.show_id = sh.id AND p.provider = 'tvmaze' AND p.scope = '')`)(g.where),
    db.prepare(
      `UPDATE work_items SET due_at = ${NOW_MS}, priority = MAX(priority, 1), reason = 'new'
        WHERE kind = '${DETAIL_KIND}' AND state = 'idle' AND due_at > ${NOW_MS}
          AND COALESCE(backoff_until, 0) <= ${NOW_MS}
          AND EXISTS (SELECT 1 FROM provider_snapshots p WHERE p.show_id = work_items.show_id
                AND p.provider = 'tvmaze' AND p.scope = ''
                AND p.last_checked_at < (SELECT MAX(a.monitored_since) FROM watchlist_associations a
                      WHERE a.show_id = work_items.show_id AND a.effective_monitoring = 1))
          AND ${g.where}`,
    ),
  ]);
}

export async function isWanted(db: D1Database, showId: number): Promise<boolean> {
  const row = await db.prepare(`SELECT ${wantedSql("?1")} AS wanted`).bind(showId).first<{ wanted: number }>();
  return row?.wanted === 1;
}
