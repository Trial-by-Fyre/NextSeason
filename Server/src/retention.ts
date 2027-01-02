// Retention purge (design §8). Bounded batches; repeats while there is backlog
// and time. Shared events are never purged here (retained indefinitely, #18).

import { guardedBatch, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import { storedDate } from "./push/reminder";

const DAY = 24 * 60 * 60 * 1000;
export const PURGE_BATCH = 500;

export interface Rule {
  name: string;
  statements: (db: D1Database, where: string) => D1PreparedStatement[];
}

const olderThan = (days: number) => `${NOW_MS} - ${days * DAY}`;

export const RULES: Rule[] = [
  {
    // Finished deliveries 90 days, then only counted by day, kind and state.
    name: "deliveries",
    statements: (db, where) => {
      const batch = `SELECT id FROM deliveries
        WHERE state IN ('apns_accepted','apns_ambiguous','apns_rejected','expired','suppressed') AND updated_at < ${olderThan(90)}
        LIMIT ${PURGE_BATCH}`;
      return [
        db.prepare(
          `INSERT INTO delivery_summaries (day, kind, state, count)
           SELECT date(created_at / 1000, 'unixepoch'), kind, state, COUNT(*)
             FROM deliveries WHERE id IN (${batch}) AND ${where} GROUP BY 1, 2, 3
           ON CONFLICT (day, kind, state) DO UPDATE SET count = count + excluded.count`,
        ),
        db.prepare(`DELETE FROM deliveries WHERE id IN (${batch}) AND ${where}`),
      ];
    },
  },
  {
    name: "delivery_attempts",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM delivery_attempts WHERE id IN (SELECT id FROM delivery_attempts
           WHERE started_at < ${olderThan(30)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    // What people were told about a season, until 60 days after its premiere. The
    // stored date counts too: a premiere can move without anyone being told, and
    // the season must still bring only one reminder.
    name: "season_push_history",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM season_push_history WHERE (installation_id, show_id, season) IN (
           SELECT installation_id, show_id, season FROM season_push_history
            WHERE last_date < date(${NOW_MS} / 1000 - ${60 * 86400}, 'unixepoch')
              AND ${storedDate("season_push_history.show_id", "season_push_history.season")} < date(${NOW_MS} / 1000 - ${60 * 86400}, 'unixepoch') LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "outbox_done",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM outbox WHERE id IN (SELECT id FROM outbox
           WHERE state = 'done' AND done_at < ${olderThan(30)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "detection_log",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM detection_log WHERE id IN (SELECT id FROM detection_log
           WHERE detected_at < ${olderThan(400)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "quota_reservations",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM quota_reservations WHERE id IN (SELECT id FROM quota_reservations
           WHERE state NOT IN ('reserved','dispatched') AND settled_at < ${olderThan(90)}
           LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "challenges",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM challenges WHERE id IN (SELECT id FROM challenges
           WHERE expires_at < ${NOW_MS} - ${2 * DAY} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "appstore_notifications",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM appstore_notifications WHERE notification_uuid IN (
           SELECT notification_uuid FROM appstore_notifications
            WHERE received_at < ${olderThan(90)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    // Tombstones of deleted installations: 30 days; FK cascades clean children.
    name: "deleted_installations",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM installations WHERE id IN (SELECT id FROM installations
           WHERE status = 'deleted' AND COALESCE(deleted_at, last_contact_at) < ${olderThan(30)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    // Longest counter window is one day; eight days keeps a week for debugging (L8).
    name: "counters",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM counters WHERE rowid IN (SELECT rowid FROM counters
           WHERE window_start < ${olderThan(8)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    // Longer than the 30-day Time Travel window, so replay can always match
    // an operation (design §2.7, F2).
    name: "security_ops",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM security_ops WHERE op_id IN (SELECT op_id FROM security_ops
           WHERE committed_at < ${olderThan(40)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "alerts",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM alerts WHERE key IN (SELECT key FROM alerts
           WHERE state = 'resolved' AND resolved_at < ${olderThan(90)} LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
  {
    name: "usage_daily",
    statements: (db, where) => [
      db.prepare(
        `DELETE FROM usage_daily WHERE rowid IN (SELECT rowid FROM usage_daily
           WHERE day < date(${NOW_MS} / 1000 - ${400 * 86400}, 'unixepoch') LIMIT ${PURGE_BATCH}) AND ${where}`,
      ),
    ],
  },
];

/** Orphan purge (90 days with no usable APNs token AND no authenticated
 *  contact, F9; 30 in beta) needs #25's lifecycle rules and is registered
 *  there. The journal has its own purge (purgeJournal). */
export async function purge(
  db: D1Database,
  ctx: WriteContext,
  options: { rules?: Rule[]; maxRounds?: number } = {},
): Promise<Record<string, number>> {
  const rules = options.rules ?? RULES;
  const totals: Record<string, number> = {};
  for (const rule of rules) {
    totals[rule.name] = 0;
    for (let round = 0; round < (options.maxRounds ?? 20); round++) {
      const outcome = await guardedBatch(db, ctx, (g) => rule.statements(db, g.where));
      if (!outcome.ok) return totals;
      const deleted = outcome.results[outcome.results.length - 1]!.meta.changes;
      totals[rule.name] = (totals[rule.name] ?? 0) + deleted;
      if (deleted < PURGE_BATCH) break;
    }
  }
  return totals;
}
