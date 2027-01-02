// The single write path for the main database (design §3, spec §3.2).
//
// Statement 1 is the guard. It writes only if the restore fence still matches,
// the writer's deadline (database clock) hasn't passed and, when given, the
// installation is still in an allowed state. Every later statement must include
// `guard.where`, so nothing else writes when the guard wrote nothing. D1 runs a
// batch as one transaction, so a concurrent writer can't change the guard's
// inputs between the guard and its dependent statements.

import { NOW_MS, newId, sqlId } from "./sql";

/** Defaults from design §2.2. */
export const MAX_WRITER_AGE_MS = 10 * 60 * 1000;

export interface Usage {
  rowsRead: number;
  rowsWritten: number;
}

/** One per request, cron run or queue message. Never shared across them. */
export interface WriteContext {
  /** Lease owner for this context. Not used as a guard ID (review 1 M9). */
  readonly owner: string;
  /** Restore fence read uncached at context start. */
  readonly fence: string;
  /** Database-clock start and deadline, in milliseconds. */
  readonly start: number;
  readonly deadline: number;
  readonly usage: Usage;
}

export interface InstallationGuard {
  id: string;
  generation: number;
  allowedStatuses: readonly string[];
  /** Extra condition on the installation row, evaluated inside the guard
   *  statement (Phase 2 §6.3), for example `current_revision < 7`. Values must
   *  be bound through `extraParams`; they follow the guard's own parameters. */
  extraWhere?: string;
  extraParams?: readonly unknown[];
}

export interface Guard {
  readonly id: string;
  /** SQL condition every dependent statement must include. */
  readonly where: string;
}

export type GuardFailure = "fenced" | "expired" | "installation_changed";

export type BatchOutcome =
  | { ok: true; results: D1Result[] }
  | { ok: false; reason: GuardFailure };

/** Reads the fence and the database clock from the primary, uncached. */
export async function openContext(
  db: D1Database,
  maxAgeMs = MAX_WRITER_AGE_MS,
): Promise<WriteContext> {
  const row = await db
    .prepare(`SELECT value AS fence, ${NOW_MS} AS now FROM config WHERE key = 'fence'`)
    .first<{ fence: string; now: number }>();
  if (!row) throw new Error("config.fence is missing; migrations not applied");
  return {
    owner: newId(),
    fence: row.fence,
    start: row.now,
    deadline: row.now + maxAgeMs,
    usage: { rowsRead: 0, rowsWritten: 0 },
  };
}

export function recordUsage(ctx: WriteContext, results: D1Result[] | D1Result): void {
  for (const result of Array.isArray(results) ? results : [results]) {
    ctx.usage.rowsRead += result.meta?.rows_read ?? 0;
    ctx.usage.rowsWritten += result.meta?.rows_written ?? 0;
  }
}

/** Read-only query helper that still meters usage. */
export async function readAll<T>(
  ctx: WriteContext,
  statement: D1PreparedStatement,
): Promise<T[]> {
  const result = await statement.all<T>();
  recordUsage(ctx, result);
  return result.results;
}

/** Several reads as one consistent picture of the database. */
export async function readBatch(db: D1Database, ctx: WriteContext, statements: D1PreparedStatement[]): Promise<Record<string, unknown>[][]> {
  const results = await db.batch<Record<string, unknown>>(statements);
  recordUsage(ctx, results);
  return results.map((r) => r.results);
}

export async function guardedBatch(
  db: D1Database,
  ctx: WriteContext,
  build: (guard: Guard) => D1PreparedStatement[],
  options: { installation?: InstallationGuard } = {},
): Promise<BatchOutcome> {
  const guardId = newId();
  const fenceAndDeadline =
    `(SELECT value FROM config WHERE key = 'fence') = ?1 AND ${NOW_MS} < ?2`;
  let guardStatement: D1PreparedStatement;
  let where: string;
  let cleanup: D1PreparedStatement | undefined;

  if (options.installation) {
    const { id, generation, allowedStatuses, extraWhere, extraParams = [] } = options.installation;
    if (allowedStatuses.length === 0) throw new Error("No allowed installation statuses");
    const statusList = allowedStatuses.map((_, i) => `?${i + 5}`).join(", ");
    const genIndex = allowedStatuses.length + 5;
    // Extra parameters are numbered after the generation; `?` placeholders in
    // extraWhere are rewritten to those numbers.
    let next = genIndex + 1;
    const extra = extraWhere ? ` AND (${extraWhere.replace(/\?(?!\d)/g, () => `?${next++}`)})` : "";
    if (next - genIndex - 1 !== extraParams.length) throw new Error("extraWhere parameter count mismatch");
    guardStatement = db
      .prepare(
        `UPDATE installations SET write_attempt = ?3
          WHERE id = ?4 AND credential_generation = ?${genIndex}
            AND status IN (${statusList}) AND ${fenceAndDeadline}${extra}`,
      )
      .bind(ctx.fence, ctx.deadline, guardId, id, ...allowedStatuses, generation, ...extraParams);
    where = `EXISTS (SELECT 1 FROM installations WHERE id = ${sqlId(id)} AND write_attempt = ${sqlId(guardId)})`;
  } else {
    guardStatement = db
      .prepare(
        `INSERT INTO write_guards (guard_id, created_at)
         SELECT ?3, ${NOW_MS} WHERE ${fenceAndDeadline}`,
      )
      .bind(ctx.fence, ctx.deadline, guardId);
    where = `EXISTS (SELECT 1 FROM write_guards WHERE guard_id = ${sqlId(guardId)})`;
    cleanup = db.prepare(`DELETE FROM write_guards WHERE guard_id = ?`).bind(guardId);
  }

  const dependent = build({ id: guardId, where });
  const statements = [guardStatement, ...dependent, ...(cleanup ? [cleanup] : [])];
  const results = await db.batch(statements);
  recordUsage(ctx, results);

  if ((results[0]?.meta.changes ?? 0) === 0) {
    return { ok: false, reason: await classifyFailure(db, ctx) };
  }
  return { ok: true, results: results.slice(1, 1 + dependent.length) };
}

async function classifyFailure(db: D1Database, ctx: WriteContext): Promise<GuardFailure> {
  const row = await db
    .prepare(`SELECT value AS fence, ${NOW_MS} AS now FROM config WHERE key = 'fence'`)
    .first<{ fence: string; now: number }>();
  if (!row || row.fence !== ctx.fence) return "fenced";
  if (row.now >= ctx.deadline) return "expired";
  return "installation_changed";
}

/** Throws unless the batch committed; for callers where a guard failure is an
 *  abort of the whole job (cron, consumers). */
export class GuardFailedError extends Error {
  constructor(readonly reason: GuardFailure) {
    super(`Guarded batch did not commit: ${reason}`);
  }
}

export async function mustCommit(
  db: D1Database,
  ctx: WriteContext,
  build: (guard: Guard) => D1PreparedStatement[],
  options: { installation?: InstallationGuard } = {},
): Promise<D1Result[]> {
  const outcome = await guardedBatch(db, ctx, build, options);
  if (!outcome.ok) throw new GuardFailedError(outcome.reason);
  return outcome.results;
}
