// PUT /v1/watchlist (spec §5, Phase 2 §6.1–6.4): complete snapshots with a
// client revision, replaced atomically in one installation-guarded batch whose
// guard carries `current_revision < :rev`. Never a partial Watchlist.

import { incrementMany } from "./counters";
import { NOW_MS } from "./db/sql";
import { sha256Hex } from "./http/auth";
import { parseJson } from "./http/body";
import { requireAuth, type RequestContext } from "./http/context";
import { ApiError, badRequest, json, rateLimited } from "./http/errors";
import { canonicalJson } from "./identity/client-data";
import { projectInstallation } from "./projection";
import { commit, installationGuard } from "./security/live";
import { DAY_MS, RANDOM_TOKEN } from "./security/sql";

export const MAX_SHOWS = 1000; // D23-1 abuse ceiling
const MIN_ADDED_AT = Date.UTC(2000, 0, 1);

export interface SnapshotShow {
  tvmazeId: number;
  state: "active" | "paused";
  addedAt: number;
  order: number;
}

export interface Snapshot {
  revision: number;
  country: string | null;
  shows: SnapshotShow[];
}

export function parseSnapshot(body: Record<string, unknown>, now: number): Snapshot {
  const { revision, complete, country, shows } = body;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) throw badRequest("revision");
  if (complete !== true) throw badRequest("complete");
  if (country !== null && (typeof country !== "string" || !/^[A-Z]{2}$/.test(country))) throw badRequest("country");
  if (!Array.isArray(shows)) throw badRequest("shows");
  if (shows.length > MAX_SHOWS) throw new ApiError(400, "watchlist_too_large", { limit: MAX_SHOWS });
  const seen = new Set<number>();
  const parsed = shows.map((s: unknown): SnapshotShow => {
    if (s === null || typeof s !== "object") throw badRequest("show");
    const { tvmazeId, state, addedAt, order } = s as Record<string, unknown>;
    if (typeof tvmazeId !== "number" || !Number.isSafeInteger(tvmazeId) || tvmazeId < 1) throw badRequest("tvmazeId");
    if (seen.has(tvmazeId)) throw badRequest("duplicate tvmazeId");
    seen.add(tvmazeId);
    if (state !== "active" && state !== "paused") throw badRequest("state");
    const added = typeof addedAt === "string" ? Date.parse(addedAt) : NaN;
    if (!Number.isFinite(added) || added < MIN_ADDED_AT || added > now + DAY_MS) throw badRequest("addedAt");
    if (typeof order !== "number" || !Number.isSafeInteger(order) || order < 0) throw badRequest("order");
    return { tvmazeId, state, addedAt: added, order };
  });
  return { revision, country: (country as string | null) ?? null, shows: parsed };
}

/** SHA-256(JCS({country, shows sorted by tvmazeId, addedAt as epoch ms})) (§6.2). */
export async function snapshotHash(snapshot: Snapshot): Promise<string> {
  const shows = [...snapshot.shows].sort((a, b) => a.tvmazeId - b.tvmazeId);
  return sha256Hex(canonicalJson({ country: snapshot.country, shows }));
}

export async function handleWatchlist(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const snapshot = parseSnapshot(parseJson(rc), rc.now);
  const hash = await snapshotHash(snapshot);
  const db = rc.env.DB;
  const current = await db.prepare(
    `SELECT current_revision, snapshot_hash, country FROM installations WHERE id = ?`,
  ).bind(auth.installationId).first<{ current_revision: number; snapshot_hash: string | null; country: string | null }>();
  if (!current) throw new ApiError(401, "unauthenticated");
  if (snapshot.revision === current.current_revision && hash === current.snapshot_hash) {
    return json(200, { revision: snapshot.revision, currentRevision: current.current_revision });
  }
  if (snapshot.revision <= current.current_revision) {
    throw new ApiError(409, "stale_revision", { currentRevision: current.current_revision });
  }
  const ids = JSON.stringify(snapshot.shows.map((s) => s.tvmazeId));
  // New-show creation budget (§6.4, F8), reserved before the batch for the
  // number of unknown IDs. Reorders, removals and known shows never touch it.
  const unknown = await db.prepare(
    `SELECT COUNT(*) AS n FROM json_each(?) WHERE value NOT IN (SELECT id FROM shows)`,
  ).bind(ids).first<{ n: number }>();
  if ((unknown?.n ?? 0) > 0) {
    const admitted = await incrementMany(db, rc.ctx, [
      { name: "new_shows", windowMs: DAY_MS, limit: rc.flags.newShowDaily, units: unknown!.n },
    ]);
    if (!admitted.admitted) throw rateLimited(admitted.retryAfterS);
  }
  const showsJson = JSON.stringify(snapshot.shows.map((s) => ({ id: s.tvmazeId, state: s.state, addedAt: s.addedAt, order: s.order })));
  const countryChanged = snapshot.country !== current.country;
  try {
    await commit(rc, (g) => [
      db.prepare(
        `INSERT INTO shows (id, validation, created_at) SELECT value, 'pending', ${NOW_MS} FROM json_each(?)
          WHERE ${g.where} ON CONFLICT (id) DO NOTHING`,
      ).bind(ids),
      db.prepare(
        `DELETE FROM watchlist_associations WHERE installation_id = ?1
            AND show_id NOT IN (SELECT value FROM json_each(?2)) AND ${g.where}`,
      ).bind(auth.installationId, ids),
      db.prepare(
        `INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq)
         SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.state'), json_extract(value, '$.addedAt'),
                json_extract(value, '$.order'), (SELECT COALESCE(MAX(seq), 0) FROM events)
           FROM json_each(?2) WHERE ${g.where}
         ON CONFLICT (installation_id, show_id) DO UPDATE SET
           state = excluded.state, added_at = excluded.added_at, sort_order = excluded.sort_order
         WHERE watchlist_associations.state IS NOT excluded.state
            OR watchlist_associations.added_at IS NOT excluded.added_at
            OR watchlist_associations.sort_order IS NOT excluded.sort_order`,
      ).bind(auth.installationId, showsJson),
      db.prepare(
        `UPDATE installations SET current_revision = ?2, snapshot_hash = ?3,
                projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS},
                country = ?4,
                country_baseline_seq = CASE WHEN ?5 = 1 THEN (SELECT COALESCE(MAX(seq), 0) FROM events)
                                            ELSE country_baseline_seq END,
                country_changed_at = CASE WHEN ?5 = 1 THEN ${NOW_MS} ELSE country_changed_at END
          WHERE id = ?1 AND ${g.where}`,
      ).bind(auth.installationId, snapshot.revision, hash, snapshot.country, countryChanged ? 1 : 0),
      // A country change sets a new regional baseline and suppresses pending
      // availability deliveries for other countries (spec §5, #18).
      ...(countryChanged ? [db.prepare(
        `UPDATE deliveries SET state = 'suppressed', updated_at = ${NOW_MS}
          WHERE installation_id = ?1 AND state = 'pending'
            AND event_seq IN (SELECT seq FROM events WHERE country IS NOT NULL AND country IS NOT ?2)
            AND ${g.where}`,
      ).bind(auth.installationId, snapshot.country)] : []),
    ], installationGuard(rc, { extraWhere: "current_revision < ?", extraParams: [snapshot.revision] }));
  } catch (error) {
    if (error instanceof ApiError && error.code === "installation_changed") {
      const row = await db.prepare(`SELECT current_revision, snapshot_hash FROM installations WHERE id = ?`)
        .bind(auth.installationId).first<{ current_revision: number; snapshot_hash: string | null }>();
      if (row && row.current_revision === snapshot.revision && row.snapshot_hash === hash) {
        return json(200, { revision: snapshot.revision, currentRevision: row.current_revision });
      }
      throw new ApiError(409, "stale_revision", { currentRevision: row?.current_revision ?? 0 });
    }
    throw error;
  }
  rc.waitUntil(projectInstallation(rc.env, auth.installationId, { ctx: rc.ctx }).catch(() => undefined));
  return json(200, { revision: snapshot.revision, currentRevision: snapshot.revision });
}
