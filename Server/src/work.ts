// Shared work items, leases and checkpoints (design §6). One row per show per
// kind, however many installations want it, so provider work is independent
// of client request volume.

import { guardedBatch, readAll, type BatchOutcome, type WriteContext } from "./db/guarded";
import { NOW_MS, newId, sqlId } from "./db/sql";

export const WORK_LEASE_MS = 5 * 60 * 1000;
export const MAX_WORK_FAILURES = 8;
const PARKED_RETRY_MS = 24 * 60 * 60 * 1000;

export interface WorkItem {
  id: string;
  kind: string;
  show_id: number;
  scope: string;
  attempts: number;
}

/** Coalescing upsert: only ever moves due_at earlier and priority higher, but
 *  never before backoff_until, so client requests can't bypass outage backoff
 *  (F7). A request against a leased item is kept in requested_due_at (M11). */
export async function requestWork(
  db: D1Database,
  ctx: WriteContext,
  request: { kind: string; showId: number; scope?: string; dueAt: number; priority?: number },
): Promise<BatchOutcome> {
  return guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO work_items (id, kind, show_id, scope, due_at, priority, state, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'idle', ${NOW_MS} WHERE ${g.where}
       ON CONFLICT (kind, show_id, scope) DO UPDATE SET
         due_at = CASE WHEN work_items.state = 'leased' THEN work_items.due_at
                       ELSE MAX(MIN(work_items.due_at, excluded.due_at), COALESCE(work_items.backoff_until, 0)) END,
         requested_due_at = CASE WHEN work_items.state = 'leased'
                       THEN MIN(COALESCE(work_items.requested_due_at, excluded.due_at), excluded.due_at)
                       ELSE work_items.requested_due_at END,
         priority = MAX(work_items.priority, excluded.priority)`,
    ).bind(newId(), request.kind, request.showId, request.scope ?? "", request.dueAt, request.priority ?? 0),
  ]);
}

/** Leases due items (and parked items due for their daily retry). */
export async function claimWork(
  db: D1Database,
  ctx: WriteContext,
  kind: string,
  limit: number,
): Promise<WorkItem[]> {
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE work_items SET state = 'leased', lease_owner = ?1, lease_until = ${NOW_MS} + ?2
        WHERE id IN (
          SELECT id FROM (SELECT id FROM work_items WHERE kind = ?3 AND state = 'idle' AND due_at <= ${NOW_MS}
                           ORDER BY priority DESC, due_at LIMIT ?4)
          UNION ALL
          SELECT id FROM (SELECT id FROM work_items WHERE kind = ?3 AND state = 'leased' AND lease_until < ${NOW_MS}
                           ORDER BY lease_until LIMIT ?4)
          UNION ALL
          SELECT id FROM (SELECT id FROM work_items WHERE kind = ?3 AND state = 'parked' AND due_at <= ${NOW_MS}
                           ORDER BY due_at LIMIT ?4)
          LIMIT ?4)
          AND ${g.where}`,
    ).bind(ctx.owner, WORK_LEASE_MS, kind, limit),
  ]);
  if (!outcome.ok) return [];
  return readAll<WorkItem>(
    ctx,
    db.prepare(
      `SELECT id, kind, show_id, scope, attempts FROM work_items
        WHERE lease_owner = ? AND state = 'leased' ORDER BY priority DESC, due_at`,
    ).bind(ctx.owner),
  );
}

export async function renewLease(db: D1Database, ctx: WriteContext, itemId: string): Promise<boolean> {
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE work_items SET lease_until = ${NOW_MS} + ?1
        WHERE id = ?2 AND lease_owner = ?3 AND state = 'leased' AND ${g.where}`,
    ).bind(WORK_LEASE_MS, itemId, ctx.owner),
  ]);
  return outcome.ok && outcome.results[0]!.meta.changes > 0;
}

/**
 * Completes an item. Extra statements (snapshot and event writes, checkpoint)
 * commit in the same batch and only if this context still holds the lease.
 */
export async function completeWork(
  db: D1Database,
  ctx: WriteContext,
  itemId: string,
  nextDueAt: number,
  extra: (holdsLease: string) => D1PreparedStatement[] = () => [],
): Promise<boolean> {
  const outcome = await guardedBatch(db, ctx, (g) => {
    const holdsLease = `EXISTS (SELECT 1 FROM work_items WHERE id = ${sqlId(itemId)}
      AND lease_owner = ${sqlId(ctx.owner)} AND state = 'leased')`;
    return [
      ...extra(`${g.where} AND ${holdsLease}`),
      db.prepare(
        `UPDATE work_items SET state = 'idle', lease_owner = NULL, lease_until = NULL,
           due_at = MIN(?1, COALESCE(requested_due_at, ?1)), requested_due_at = NULL,
           backoff_until = NULL, attempts = 0, last_error_code = NULL, last_success_at = ${NOW_MS}
          WHERE id = ?2 AND lease_owner = ?3 AND state = 'leased' AND ${g.where}`,
      ).bind(nextDueAt, itemId, ctx.owner),
    ];
  });
  return outcome.ok && outcome.results[outcome.results.length - 1]!.meta.changes > 0;
}

/** Backoff min(2^attempts × 5 min, 24 h) with jitter; parked after 8 failures. */
export async function failWork(
  db: D1Database,
  ctx: WriteContext,
  itemId: string,
  code: string,
): Promise<"retry" | "parked" | "lost_lease"> {
  const jitter = Math.floor(Math.random() * 60_000);
  const backoff = `CASE WHEN attempts + 1 >= ?2 THEN ${NOW_MS} + ?3
                  ELSE ${NOW_MS} + MIN((1 << (attempts + 1)) * 300000, 86400000) + ?4 END`;
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE work_items SET
         attempts = attempts + 1,
         last_error_code = ?1,
         lease_owner = NULL, lease_until = NULL, requested_due_at = NULL,
         state = CASE WHEN attempts + 1 >= ?2 THEN 'parked' ELSE 'idle' END,
         due_at = ${backoff},
         backoff_until = ${backoff}
        WHERE id = ?5 AND lease_owner = ?6 AND state = 'leased' AND ${g.where}
        RETURNING state`,
    ).bind(code, MAX_WORK_FAILURES, PARKED_RETRY_MS, jitter, itemId, ctx.owner),
  ]);
  if (!outcome.ok) return "lost_lease";
  const row = outcome.results[0]!.results[0] as { state: string } | undefined;
  if (!row) return "lost_lease";
  return row.state === "parked" ? "parked" : "retry";
}

export function checkpointStatement(db: D1Database, condition: string, name: string, value: unknown) {
  return db.prepare(
    `INSERT INTO checkpoints (name, value_json, updated_at)
     SELECT ?1, ?2, ${NOW_MS} WHERE ${condition}
     ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).bind(name, JSON.stringify(value));
}

export async function readCheckpoint<T>(db: D1Database, name: string): Promise<T | undefined> {
  const row = await db.prepare(`SELECT value_json FROM checkpoints WHERE name = ?`).bind(name)
    .first<{ value_json: string }>();
  return row ? (JSON.parse(row.value_json) as T) : undefined;
}
