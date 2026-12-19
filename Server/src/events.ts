// Durable event recording (design §4). The snapshot, any new semantic events
// and one outbox row per new event commit in a single guarded batch.

import { guardedBatch, type BatchOutcome, type WriteContext } from "./db/guarded";
import { NOW_MS, newId, sqlId } from "./db/sql";

export interface SemanticChange {
  /** Deterministic key from the classifier (#26), e.g. "season:123:S5:announced". */
  eventKey: string;
  kind: string;
  country?: string;
  payload: Record<string, unknown>;
}

export interface Observation {
  showId: number;
  provider: string;
  scope?: string;
  /** Provider's monotonic version (for example TVMaze `updated`). */
  observedVersion: number;
  /** Revision of the snapshot the classifier compared against; null when
   *  there was none (F5). */
  expectedRevision: number | null;
  /** The work lease this observation was made under, if any (F5). */
  lease?: { workItemId: string };
  /** Normalized state. Required when complete. */
  snapshot?: Record<string, unknown>;
  /** False for failed, partial or ambiguous responses. */
  complete: boolean;
  errorCode?: string;
  changes?: SemanticChange[];
}

export type RecordOutcome =
  | { ok: true; applied: boolean; revision: number | null; newEvents: number; newOutboxIds: string[] }
  | Extract<BatchOutcome, { ok: false }>
  | { ok: false; reason: "conflict" | "lease_lost" };

export const FANOUT_KIND = "fanout";

export async function snapshotHash(snapshot: Record<string, unknown>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(snapshot)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Records one classified provider response (design §4). The snapshot, its new
 * events and one outbox row per new event commit together, and only if the
 * stored snapshot is still the revision the classifier compared against and,
 * when given, the caller still holds its work lease.
 */
export async function recordObservation(
  db: D1Database,
  ctx: WriteContext,
  observation: Observation,
): Promise<RecordOutcome> {
  const scope = observation.scope ?? "";
  const changes = observation.changes ?? [];
  if (!observation.complete && changes.length > 0) {
    throw new Error("An incomplete observation can't carry changes");
  }
  if (observation.complete && !observation.snapshot) {
    throw new Error("A complete observation needs a snapshot");
  }
  if (new Set(changes.map((c) => c.eventKey)).size !== changes.length) {
    throw new Error("Duplicate event keys in one observation"); // M1
  }
  const expected = observation.expectedRevision;
  const snapshotJson = observation.complete ? JSON.stringify(observation.snapshot) : "";
  const hash = observation.complete ? await snapshotHash(observation.snapshot!) : "";
  const leaseCondition = observation.lease
    ? `EXISTS (SELECT 1 FROM work_items WHERE id = ${sqlId(observation.lease.workItemId)}
        AND lease_owner = ${sqlId(ctx.owner)} AND state = 'leased')`
    : "1";

  const outboxIds = changes.map(() => newId());
  const outcome = await guardedBatch(db, ctx, (guard) => {
    const gate = `${guard.where} AND ${leaseCondition}`;
    if (!observation.complete) {
      // Keep last-known-good; record only the check and its error (#18).
      return [
        db.prepare(
          `UPDATE provider_snapshots SET last_checked_at = ${NOW_MS}, last_error_code = ?
            WHERE show_id = ? AND provider = ? AND scope = ? AND ${gate}`,
        ).bind(observation.errorCode ?? "incomplete", observation.showId, observation.provider, scope),
      ];
    }

    const statements: D1PreparedStatement[] = [
      // Insert only when the classifier saw no snapshot; update only from the
      // revision it saw, and only for a newer version or a same-version
      // correction (F5).
      expected === null
        ? db.prepare(
            `INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json,
               snapshot_hash, revision, observed_at, last_good_at, last_checked_at, last_error_code, write_guard)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, 1, ${NOW_MS}, ${NOW_MS}, ${NOW_MS}, NULL, ?7 WHERE ${gate}
             ON CONFLICT (show_id, provider, scope) DO NOTHING
             RETURNING revision`,
          ).bind(observation.showId, observation.provider, scope, observation.observedVersion, snapshotJson, hash, guard.id)
        : db.prepare(
            `UPDATE provider_snapshots SET observed_version = ?4, snapshot_json = ?5, snapshot_hash = ?6,
               revision = revision + 1, observed_at = ${NOW_MS}, last_good_at = ${NOW_MS},
               last_checked_at = ${NOW_MS}, last_error_code = NULL, write_guard = ?7
              WHERE show_id = ?1 AND provider = ?2 AND scope = ?3 AND revision = ?8
                AND (?4 > observed_version OR (?4 = observed_version AND ?6 <> snapshot_hash))
                AND ${gate}
              RETURNING revision`,
          ).bind(
            observation.showId, observation.provider, scope, observation.observedVersion,
            snapshotJson, hash, guard.id, expected,
          ),
      // An older or identical version still counts as a successful check.
      db.prepare(
        `UPDATE provider_snapshots SET last_checked_at = ${NOW_MS}
          WHERE show_id = ? AND provider = ? AND scope = ? AND revision = ?
            AND write_guard IS NOT ? AND ${gate}`,
      ).bind(observation.showId, observation.provider, scope, expected ?? -1, guard.id),
    ];

    const snapshotApplied = `EXISTS (SELECT 1 FROM provider_snapshots
      WHERE show_id = ${Number(observation.showId)} AND provider = ? AND scope = ? AND write_guard = ${sqlId(guard.id)})`;

    for (const change of changes) {
      statements.push(
        db.prepare(
          `INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard)
           SELECT ?, ?, ?, ?, ?, ${NOW_MS}, ? WHERE ${gate} AND ${snapshotApplied}
           ON CONFLICT (event_key) DO NOTHING`,
        ).bind(
          change.eventKey, observation.showId, change.kind, change.country ?? null,
          JSON.stringify(change.payload), guard.id, observation.provider, scope,
        ),
      );
    }
    // One outbox row per event inserted by *this* batch only, looked up by
    // event_key so the indefinitely retained table is never scanned.
    for (const [i, change] of changes.entries()) {
      statements.push(
        db.prepare(
          `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at)
           SELECT ?, ?, CAST(seq AS TEXT), 'pending', ${NOW_MS}, ${NOW_MS}
             FROM events WHERE event_key = ? AND created_guard = ? AND ${gate}`,
        ).bind(outboxIds[i], FANOUT_KIND, change.eventKey, guard.id),
      );
    }
    return statements;
  });

  if (!outcome.ok) return outcome;
  const first = outcome.results[0];
  const touched = (first?.meta.changes ?? 0) > 0;
  if (observation.complete && touched) {
    const revision = (first!.results[0] as { revision: number } | undefined)?.revision ?? null;
    const eventResults = outcome.results.slice(2, 2 + changes.length);
    const outboxResults = outcome.results.slice(2 + changes.length);
    const newEvents = eventResults.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
    const newOutboxIds = outboxIds.filter((_, i) => (outboxResults[i]?.meta.changes ?? 0) > 0);
    return { ok: true, applied: true, revision, newEvents, newOutboxIds };
  }

  // Nothing applied: a stale revision, a lost lease, or simply nothing new.
  if (observation.lease) {
    const held = await db
      .prepare(`SELECT 1 AS held FROM work_items WHERE id = ? AND lease_owner = ? AND state = 'leased'`)
      .bind(observation.lease.workItemId, ctx.owner)
      .first<{ held: number }>();
    if (!held) return { ok: false, reason: "lease_lost" };
  }
  if (!observation.complete) return { ok: true, applied: false, revision: null, newEvents: 0, newOutboxIds: [] };
  const stored = await db
    .prepare(`SELECT revision FROM provider_snapshots WHERE show_id = ? AND provider = ? AND scope = ?`)
    .bind(observation.showId, observation.provider, scope)
    .first<{ revision: number }>();
  if ((stored?.revision ?? null) !== expected) return { ok: false, reason: "conflict" };
  return { ok: true, applied: false, revision: expected, newEvents: 0, newOutboxIds: [] };
}
