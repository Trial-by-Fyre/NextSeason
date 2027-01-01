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
  /** Provider's version (for example TVMaze `updated`). Ignored for `calendar`. */
  observedVersion: number;
  /** write_seq of the row the classifier compared against; null when there was
   *  none (F5, #26 §2.2a). */
  expectedSeq: number | null;
  /** The work lease this observation was made under, if any (F5). */
  lease?: { workItemId: string };
  /** Normalized state. Required when complete, except for `held`. */
  snapshot?: Record<string, unknown>;
  /** False for failed, partial or ambiguous responses. */
  complete: boolean;
  /**
   * What a complete observation means (#26 §2.2a):
   * - observed (default): accepted if its version isn't lower than the stored one
   * - correction: a confirmed lower version
   * - calendar: time passed; no provider response, so version and validation stay
   * - held: suspicious; only the check and the pending state are recorded
   */
  mode?: "observed" | "correction" | "calendar" | "held";
  /** Accepted, but part of the stored content couldn't be confirmed: the
   *  validation time stays, and this code is recorded. */
  unverified?: "first_episode_unverified";
  /** Pending confirmations and occurrence counts. Unchanged when omitted. */
  classifier?: Record<string, unknown>;
  errorCode?: string;
  changes?: SemanticChange[];
  /** More statements for the same batch. `condition` holds only if this
   *  observation was accepted. */
  extra?: (condition: string) => D1PreparedStatement[];
}

/** Larger snapshots are refused, so last-known-good stays (D1 rows end at 2 MB). */
export const MAX_SNAPSHOT_BYTES = 1_000_000;

export type RecordOutcome =
  /** accepted: the response was consistent and recorded. applied: it also
   *  changed the stored content. */
  | { ok: true; accepted: boolean; applied: boolean; revision: number | null; newEvents: number; newOutboxIds: string[] }
  | Extract<BatchOutcome, { ok: false }>
  | { ok: false; reason: "conflict" | "lease_lost" };

export const FANOUT_KIND = "fanout";

export async function snapshotHash(snapshot: Record<string, unknown>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(snapshot)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Records one classified provider response (design §4, #26 §2.2a). The
 * snapshot, its new events and one outbox row per new event commit together,
 * and only if the stored row is still the one the classifier compared against
 * and, when given, the caller still holds its work lease.
 */
export async function recordObservation(
  db: D1Database,
  ctx: WriteContext,
  observation: Observation,
): Promise<RecordOutcome> {
  const { showId, provider, observedVersion } = observation;
  const scope = observation.scope ?? "";
  const mode = observation.mode ?? "observed";
  const changes = observation.changes ?? [];
  if (!/^[a-z_]+$/.test(provider) || !/^[A-Z]{0,2}$/.test(scope) || !Number.isSafeInteger(showId)) {
    throw new Error("Refusing to inline an unexpected provider, scope or show");
  }
  if ((!observation.complete || mode === "held") && changes.length > 0) {
    throw new Error("An incomplete observation can't carry changes");
  }
  if (observation.complete && mode !== "held" && !observation.snapshot) {
    throw new Error("A complete observation needs a snapshot");
  }
  if (new Set(changes.map((c) => c.eventKey)).size !== changes.length) {
    throw new Error("Duplicate event keys in one observation"); // M1
  }
  const snapshotJson = observation.snapshot ? JSON.stringify(observation.snapshot) : "";
  const classifierJson = observation.classifier ? JSON.stringify(observation.classifier) : null;
  const stateBytes = new TextEncoder().encode(snapshotJson).length + new TextEncoder().encode(classifierJson ?? "").length;
  if (observation.complete && stateBytes > MAX_SNAPSHOT_BYTES) {
    const { snapshot: _s, classifier: _c, changes: _ch, extra: _e, ...rest } = observation;
    return recordObservation(db, ctx, { ...rest, complete: false, errorCode: "snapshot_too_large" });
  }
  const expected = observation.expectedSeq;
  const hash = observation.snapshot ? await snapshotHash(observation.snapshot) : "";
  const leaseCondition = observation.lease
    ? `EXISTS (SELECT 1 FROM work_items WHERE id = ${sqlId(observation.lease.workItemId)}
        AND lease_owner = ${sqlId(ctx.owner)} AND state = 'leased')`
    : "1";
  const thisRow = `show_id = ${showId} AND provider = '${provider}' AND scope = '${scope}'`;

  const outboxIds = changes.map(() => newId());
  const outcome = await guardedBatch(db, ctx, (guard) => {
    const gate = `${guard.where} AND ${leaseCondition}`;
    if (!observation.complete) {
      // Keep last-known-good; record only the check and its error (#18).
      return [
        db.prepare(
          `UPDATE provider_snapshots SET last_checked_at = ${NOW_MS}, last_error_code = ? WHERE ${thisRow} AND ${gate}`,
        ).bind(observation.errorCode ?? "incomplete"),
      ];
    }
    const before = db.prepare(`SELECT revision FROM provider_snapshots WHERE ${thisRow}`);
    const checkedOnly = db.prepare(
      `UPDATE provider_snapshots SET last_checked_at = ${NOW_MS}
        WHERE ${thisRow} AND write_seq = ?1 AND write_guard IS NOT ?2 AND ${gate}`,
    ).bind(expected ?? -1, guard.id);

    let write: D1PreparedStatement;
    if (mode === "held") {
      write = db.prepare(
        `UPDATE provider_snapshots SET last_checked_at = ${NOW_MS}, last_error_code = ?1, write_seq = write_seq + 1,
           classifier_json = COALESCE(?2, classifier_json), write_guard = ?3
          WHERE ${thisRow} AND write_seq = ?4 AND ${gate} RETURNING revision`,
      ).bind(observation.errorCode ?? "held", classifierJson, guard.id, expected ?? -1);
    } else if (expected === null) {
      // Insert only when the classifier saw no row (F5).
      write = db.prepare(
        `INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, snapshot_hash,
           revision, observed_at, last_good_at, last_checked_at, last_validated_at, last_error_code, write_guard,
           write_seq, classifier_json)
         SELECT ${showId}, '${provider}', '${scope}', ?1, ?2, ?3, 1, ${NOW_MS}, ${NOW_MS}, ${NOW_MS}, ${NOW_MS}, NULL, ?4,
                1, COALESCE(?5, '{}') WHERE ${gate}
         ON CONFLICT (show_id, provider, scope) DO NOTHING RETURNING revision`,
      ).bind(observedVersion, snapshotJson, hash, guard.id, classifierJson);
    } else {
      const response = mode === "calendar" ? "" : `observed_version = ?1, last_checked_at = ${NOW_MS},
           ${observation.unverified ? `last_error_code = '${observation.unverified}'` : `last_validated_at = ${NOW_MS}, last_error_code = NULL`},`;
      write = db.prepare(
        `UPDATE provider_snapshots SET ${response}
           revision = revision + (snapshot_hash <> ?3),
           observed_at = CASE WHEN snapshot_hash <> ?3 THEN ${NOW_MS} ELSE observed_at END,
           last_good_at = CASE WHEN snapshot_hash <> ?3 THEN ${NOW_MS} ELSE last_good_at END,
           snapshot_json = ?2, snapshot_hash = ?3, write_guard = ?4, write_seq = write_seq + 1,
           classifier_json = COALESCE(?5, classifier_json)
          WHERE ${thisRow} AND write_seq = ?6 AND (?7 OR ?1 >= observed_version) AND ${gate}
          RETURNING revision`,
      ).bind(observedVersion, snapshotJson, hash, guard.id, classifierJson, expected, mode === "observed" ? 0 : 1);
    }

    const accepted = `${gate} AND EXISTS (SELECT 1 FROM provider_snapshots
      WHERE ${thisRow} AND write_guard = ${sqlId(guard.id)})`;
    return [
      before,
      write,
      checkedOnly, // a lower, unconfirmed version still counts as a check
      ...changes.map((change) => db.prepare(
        `INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard)
         SELECT ?, ?, ?, ?, ?, ${NOW_MS}, ? WHERE ${accepted}
         ON CONFLICT (event_key) DO NOTHING`,
      ).bind(change.eventKey, showId, change.kind, change.country ?? null, JSON.stringify(change.payload), guard.id)),
      // One outbox row per event inserted by *this* batch only, looked up by
      // event_key so the indefinitely retained table is never scanned.
      ...changes.map((change, i) => db.prepare(
        `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at)
         SELECT ?, ?, CAST(seq AS TEXT), 'pending', ${NOW_MS}, ${NOW_MS}
           FROM events WHERE event_key = ? AND created_guard = ? AND ${gate}`,
      ).bind(outboxIds[i], FANOUT_KIND, change.eventKey, guard.id)),
      ...(observation.extra?.(accepted) ?? []),
    ];
  });

  if (!outcome.ok) return outcome;
  if (observation.complete) {
    const written = outcome.results[1]!.results[0] as { revision: number } | undefined;
    if (written) {
      const previous = (outcome.results[0]!.results[0] as { revision: number } | undefined)?.revision ?? 0;
      const inserted = outcome.results.slice(3, 3 + changes.length);
      const queued = outcome.results.slice(3 + changes.length, 3 + 2 * changes.length);
      return {
        ok: true, accepted: mode !== "held", applied: written.revision > previous, revision: written.revision,
        newEvents: inserted.reduce((n, r) => n + (r.meta.changes ?? 0), 0),
        newOutboxIds: outboxIds.filter((_, i) => (queued[i]?.meta.changes ?? 0) > 0),
      };
    }
  } else if ((outcome.results[0]!.meta.changes ?? 0) > 0) {
    return { ok: true, accepted: false, applied: false, revision: null, newEvents: 0, newOutboxIds: [] };
  }

  // Nothing written: a lost lease, a changed row, or a lower version.
  if (observation.lease) {
    const held = await db
      .prepare(`SELECT 1 AS held FROM work_items WHERE id = ? AND lease_owner = ? AND state = 'leased'`)
      .bind(observation.lease.workItemId, ctx.owner)
      .first<{ held: number }>();
    if (!held) return { ok: false, reason: "lease_lost" };
  }
  const nothing = { ok: true, accepted: false, applied: false, newEvents: 0, newOutboxIds: [] } as const;
  if (!observation.complete) return { ...nothing, newOutboxIds: [], revision: null };
  const stored = await db.prepare(`SELECT revision, write_seq FROM provider_snapshots WHERE ${thisRow}`)
    .first<{ revision: number; write_seq: number }>();
  if ((stored?.write_seq ?? null) !== expected) return { ok: false, reason: "conflict" };
  return { ...nothing, newOutboxIds: [], revision: stored?.revision ?? null };
}
