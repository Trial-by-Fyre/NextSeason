// New-show admission and unknown-show cleanup (Phase 2 §6.4, F8). Shows are
// admitted by live demand (an association with effective_monitoring = 1), not
// by who first sent them, round-robin across installations, within the
// per-installation and global daily quotas. Only admitted shows become
// provider demand (#26).

import { incrementMany } from "./counters";
import { mustCommit, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import { raiseAlert } from "./ops";
import { DAY_MS } from "./security/sql";
import { readCheckpoint } from "./work";

export const ADMISSIONS_PER_INSTALLATION_DAILY = 50;
export const ADMISSIONS_GLOBAL_DAILY = 500;
const PENDING_ALERT = 50_000;

export async function runAdmission(db: D1Database, ctx: WriteContext, maxAdmissions = 100): Promise<number> {
  let cursor = (await readCheckpoint<{ after: string }>(db, "admission_cursor"))?.after ?? "";
  let admitted = 0;
  // Round-robin: one show per installation per pass; passes repeat until the
  // limits are reached or a whole pass admits nothing.
  let wrapped = false;
  let progressedSinceWrap = false;
  while (admitted < maxAdmissions) {
    const { results } = await db.prepare(
      `SELECT a.installation_id, MIN(a.show_id) AS show_id
         FROM watchlist_associations a JOIN shows s ON s.id = a.show_id
        WHERE s.admitted_at IS NULL AND a.effective_monitoring = 1 AND a.installation_id > ?
        GROUP BY a.installation_id ORDER BY a.installation_id LIMIT 50`,
    ).bind(cursor).all<{ installation_id: string; show_id: number }>();
    if (results.length === 0) {
      if (cursor === "" || (wrapped && !progressedSinceWrap)) break;
      cursor = "";
      wrapped = true;
      progressedSinceWrap = false;
      continue;
    }
    for (const pair of results) {
      cursor = pair.installation_id;
      const mine = await incrementMany(db, ctx, [
        { name: `admit:${pair.installation_id}`, windowMs: DAY_MS, limit: ADMISSIONS_PER_INSTALLATION_DAILY },
      ]);
      if (!mine.admitted) continue; // this installation's quota is used: deferred_quota
      const global = await incrementMany(db, ctx, [{ name: "admit_global", windowMs: DAY_MS, limit: ADMISSIONS_GLOBAL_DAILY }]);
      if (!global.admitted) {
        await saveCursor(db, ctx, cursor);
        return admitted;
      }
      await mustCommit(db, ctx, (g) => [db.prepare(
        `UPDATE shows SET admitted_at = ${NOW_MS} WHERE id = ? AND admitted_at IS NULL AND ${g.where}`,
      ).bind(pair.show_id)]);
      admitted++;
      progressedSinceWrap = true;
      if (admitted >= maxAdmissions) break;
    }
  }
  await saveCursor(db, ctx, cursor);
  return admitted;
}

async function saveCursor(db: D1Database, ctx: WriteContext, after: string) {
  await mustCommit(db, ctx, (g) => [db.prepare(
    `INSERT INTO checkpoints (name, value_json, updated_at) SELECT 'admission_cursor', ?, ${NOW_MS} WHERE ${g.where}
     ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).bind(JSON.stringify({ after }))]);
}

/** Daily: unreferenced, unadmitted pending shows older than 24 h. Saved
 *  Watchlists are never touched. */
export async function cleanupUnknownShows(db: D1Database, ctx: WriteContext, batch = 500, rounds = 20): Promise<number> {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const [result] = await mustCommit(db, ctx, (g) => [db.prepare(
      `DELETE FROM shows WHERE id IN (
         SELECT id FROM shows s WHERE s.validation = 'pending' AND s.admitted_at IS NULL
            AND s.created_at < ${NOW_MS} - ${DAY_MS}
            AND NOT EXISTS (SELECT 1 FROM watchlist_associations a WHERE a.show_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM provider_snapshots p WHERE p.show_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.show_id = s.id)
          LIMIT ?) AND ${g.where}`,
    ).bind(batch)]);
    const n = result?.meta.changes ?? 0;
    total += n;
    if (n < batch) break;
  }
  const pending = await db.prepare(`SELECT COUNT(*) AS n FROM shows WHERE validation = 'pending'`).first<{ n: number }>();
  if ((pending?.n ?? 0) > PENDING_ALERT) await raiseAlert(db, ctx, "pending_shows_high", "warning");
  return total;
}
