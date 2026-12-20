// Security journal (design §2.6–2.7, spec §2.8). Lives in its own D1 database,
// outside the main database's restore boundary.
//
// Worker writes are single statements gated in the journal itself on
// maintenance_mode = 0 and the journal fence, so a writer or resolver that
// started before maintenance can't write once the runbook has begun.

import { NOW_MS, newId, sqlId } from "./db/sql";
import {
  guardedBatch, type BatchOutcome, type Guard, type GuardFailure, type InstallationGuard, type WriteContext,
} from "./db/guarded";

const MAINTENANCE_TTL_MS = 10_000;
/** The resolver waits this long past a writer's deadline (design §2.7). */
export const RESOLVER_MARGIN_MS = 2 * 60 * 1000;

export interface JournalFlags {
  maintenanceMode: boolean;
  eventEpoch: number;
  journalFence: string;
}

let cache: { flags: JournalFlags; at: number } | undefined;

export function clearJournalCache(): void {
  cache = undefined;
}

/** Cached for 10 s. Use for entry checks only, never as a write guard. */
export async function getJournalFlags(journal: D1Database, nowMs = Date.now()): Promise<JournalFlags> {
  if (cache && nowMs - cache.at < MAINTENANCE_TTL_MS) return cache.flags;
  const flags = await readJournalFlagsUncached(journal);
  cache = { flags, at: nowMs };
  return flags;
}

export async function readJournalFlagsUncached(journal: D1Database): Promise<JournalFlags> {
  const row = await journal
    .prepare(`SELECT maintenance_mode, event_epoch, journal_fence FROM flags WHERE id = 1`)
    .first<{ maintenance_mode: number; event_epoch: number; journal_fence: string }>();
  if (!row) throw new Error("journal flags missing; migrations not applied");
  return {
    maintenanceMode: row.maintenance_mode === 1,
    eventEpoch: row.event_epoch,
    journalFence: row.journal_fence,
  };
}

const gate = `(SELECT maintenance_mode FROM flags WHERE id = 1) = 0
  AND (SELECT journal_fence FROM flags WHERE id = 1) = ?`;

export interface JournalEntry {
  subject: string;
  action: string;
  payload: Record<string, unknown>;
  credentialGeneration?: number;
}

export type JournalRefusal = "journal_refused" | "subject_busy";

/** Step 1 of the write order: insert a pending row carrying the operation ID
 *  and the writer's deadline. Refused while the same subject has a pending
 *  row, so operations on one subject are strictly sequential (F2). */
export async function journalBegin(
  journal: D1Database,
  ctx: WriteContext,
  journalFence: string,
  opId: string,
  entry: JournalEntry,
): Promise<{ ok: true; seq: number } | { ok: false; reason: JournalRefusal }> {
  const row = await journal
    .prepare(
      `INSERT INTO journal (op_id, at, subject, action, payload_json, credential_generation, deadline, outcome)
       SELECT ?1, ${NOW_MS}, ?2, ?3, ?4, ?5, ?6, 'pending'
        WHERE ${gate.replace("?", "?7")}
          AND NOT EXISTS (SELECT 1 FROM journal WHERE subject = ?2 AND outcome = 'pending')
       RETURNING seq`,
    )
    .bind(
      opId,
      entry.subject,
      entry.action,
      JSON.stringify(entry.payload),
      entry.credentialGeneration ?? null,
      ctx.deadline,
      journalFence,
    )
    .first<{ seq: number }>();
  if (row) return { ok: true, seq: row.seq };
  const busy = await journal
    .prepare(`SELECT 1 AS busy FROM journal WHERE subject = ? AND outcome = 'pending' LIMIT 1`)
    .bind(entry.subject)
    .first<{ busy: number }>();
  return { ok: false, reason: busy ? "subject_busy" : "journal_refused" };
}

/** Step 3: resolve this writer's own row. Never touches a row already
 *  resolved by the resolver. Returns false when it changed nothing. */
export async function journalFinish(
  journal: D1Database,
  seq: number,
  outcome: "committed" | "failed",
  journalFence: string,
): Promise<boolean> {
  const result = await journal
    .prepare(
      `UPDATE journal SET outcome = ?, resolved_at = ${NOW_MS}
        WHERE seq = ? AND outcome = 'pending' AND ${gate}`,
    )
    .bind(outcome, seq, journalFence)
    .run();
  return result.meta.changes > 0;
}

/** The statement that records a committed operation in the main database. */
function securityOpStatement(db: D1Database, guard: Guard, opId: string, entry: JournalEntry) {
  return db.prepare(
    `INSERT INTO security_ops (op_id, subject, action, committed_at, guard_id)
     SELECT ?1, ?2, ?3, ${NOW_MS}, ?4 WHERE ${guard.where}`,
  ).bind(opId, entry.subject, entry.action, guard.id);
}

export type JournaledOutcome =
  | (BatchOutcome & { opId: string })
  | { ok: false; reason: JournalRefusal };

/**
 * The whole write order (spec §2.8, design §2.7): pending row, then one main
 * guarded batch that applies the mutation and records its operation ID, then
 * resolve. Only then may the caller acknowledge the client.
 */
export async function runJournaled(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  entry: JournalEntry,
  build: (guard: Guard) => D1PreparedStatement[],
  options: { installation?: InstallationGuard } = {},
): Promise<JournaledOutcome> {
  const { db, journal } = deps;
  const flags = await readJournalFlagsUncached(journal);
  if (flags.maintenanceMode) return { ok: false, reason: "journal_refused" };
  const opId = newId();
  const begun = await journalBegin(journal, ctx, flags.journalFence, opId, entry);
  if (!begun.ok) return begun;
  // If the batch throws (for example a timeout after commit), the row stays
  // pending and the resolver decides from security_ops once the writer's
  // deadline has passed.
  let dependentCount = 0;
  const outcome = await guardedBatch(db, ctx, (g) => {
    const statements = build(g);
    dependentCount = statements.length;
    return [...statements, securityOpStatement(db, g, opId, entry)];
  }, options);
  await journalFinish(journal, begun.seq, outcome.ok ? "committed" : "failed", flags.journalFence);
  if (!outcome.ok) return { ...outcome, opId };
  return { ok: true, results: outcome.results.slice(0, dependentCount), opId };
}

/** Did this specific operation commit in the main database? (F2) */
export async function operationCommitted(db: D1Database, opId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS found FROM security_ops WHERE op_id = ?`).bind(opId)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * Pending resolver (every 5 min). Touches only rows whose writer can no longer
 * commit: deadline + margin has passed on the journal clock (review 1 H1).
 * The outcome is decided by the row's own operation ID (F2).
 */
export async function resolvePending(
  journal: D1Database,
  db: D1Database,
  options: { runbookWindow?: boolean; limit?: number; beforeDecide?: () => Promise<void> } = {},
): Promise<{ committed: number; failed: number }> {
  // Normal runs need maintenance off. The runbook window (maintenance on,
  // runbook step 1) lets the resolver finish pending rows before the restore;
  // its writes are gated on still being in step 1, so a run that overlaps the
  // restore can't write from restored state (H1).
  const flags = await readJournalFlagsUncached(journal);
  const step = await journal.prepare(`SELECT runbook_step, restore_detected_at FROM flags WHERE id = 1`)
    .first<{ runbook_step: number; restore_detected_at: number | null }>();
  // After a restore outside the runbook the main DB is already rewound, so it
  // can't decide anything: those rows become 'uncertain' at step 2 instead.
  const allowed = options.runbookWindow
    ? flags.maintenanceMode && step?.runbook_step === 1 && step.restore_detected_at === null
    : !flags.maintenanceMode;
  if (!allowed) return { committed: 0, failed: 0 };
  const { results } = await journal
    .prepare(
      `SELECT seq, op_id FROM journal
        WHERE outcome = 'pending' AND deadline + ? < ${NOW_MS}
        ORDER BY deadline LIMIT ?`,
    )
    .bind(RESOLVER_MARGIN_MS, options.limit ?? 50)
    .all<{ seq: number; op_id: string }>();

  const tally = { committed: 0, failed: 0 };
  for (const row of results) {
    const outcome = (await operationCommitted(db, row.op_id)) ? "committed" : "failed";
    await options.beforeDecide?.();
    const statement = options.runbookWindow
      ? journal
          .prepare(
            `UPDATE journal SET outcome = ?, resolved_at = ${NOW_MS}
              WHERE seq = ? AND outcome = 'pending'
                AND (SELECT maintenance_mode FROM flags WHERE id = 1) = 1
                AND (SELECT runbook_step FROM flags WHERE id = 1) = 1
                AND (SELECT restore_detected_at FROM flags WHERE id = 1) IS NULL
                AND (SELECT journal_fence FROM flags WHERE id = 1) = ?`,
          )
          .bind(outcome, row.seq, flags.journalFence)
      : journal
          .prepare(
            `UPDATE journal SET outcome = ?, resolved_at = ${NOW_MS}
              WHERE seq = ? AND outcome = 'pending' AND ${gate}`,
          )
          .bind(outcome, row.seq, flags.journalFence);
    const result = await statement.run();
    if (result.meta.changes > 0) tally[outcome]++;
  }
  return tally;
}

export interface ReplayRow {
  op_id: string;
  subject: string;
  action: string;
}

/**
 * Runbook step 4 (design §2.7): applies one committed journal row to the
 * restored database, in seq order. The security_ops insert and every handler
 * statement commit together, and only if this operation isn't already present,
 * so the restore-point overlap is skipped and nothing is applied twice.
 */
export async function replayOperation(
  db: D1Database,
  ctx: WriteContext,
  row: ReplayRow,
  build: (condition: string) => D1PreparedStatement[],
): Promise<"applied" | "skipped" | GuardFailure> {
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO security_ops (op_id, subject, action, committed_at, guard_id)
       SELECT ?1, ?2, ?3, ${NOW_MS}, ?4 WHERE ${g.where}
       ON CONFLICT (op_id) DO NOTHING`,
    ).bind(row.op_id, row.subject, row.action, g.id),
    ...build(`${g.where} AND EXISTS (SELECT 1 FROM security_ops
      WHERE op_id = ${sqlId(row.op_id)} AND guard_id = ${sqlId(g.id)})`),
  ]);
  if (!outcome.ok) return outcome.reason;
  return (outcome.results[0]?.meta.changes ?? 0) > 0 ? "applied" : "skipped";
}

/** Journal retention (F11): committed and failed rows 90 days after
 *  resolution; uncertain rows 90 days after the owner's review, never before.
 *  Pending rows are never purged. Bounded batches. */
export const JOURNAL_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export async function purgeJournal(journal: D1Database, limit = 500, maxRounds = 20): Promise<number> {
  const flags = await readJournalFlagsUncached(journal);
  if (flags.maintenanceMode) return 0;
  let total = 0;
  for (let round = 0; round < maxRounds; round++) {
    const result = await journal
      .prepare(
        `DELETE FROM journal WHERE seq IN (
           SELECT seq FROM (
             SELECT seq FROM journal WHERE outcome IN ('committed','failed') AND resolved_at < ${NOW_MS} - ?1 LIMIT ?2)
           UNION ALL
           SELECT seq FROM (
             SELECT seq FROM journal WHERE outcome = 'uncertain' AND reviewed_at < ${NOW_MS} - ?1 LIMIT ?2)
           LIMIT ?2)
           AND ${gate.replace("?", "?3")}`,
      )
      .bind(JOURNAL_RETENTION_MS, limit, flags.journalFence)
      .run();
    total += result.meta.changes;
    if (result.meta.changes < limit) break;
  }
  return total;
}

export interface QuotaCheckpoint {
  provider: string;
  periodKey: string;
  usedHighWater: number;
  provisionalHighWater: number;
  hardLimit: number;
  planningLimit: number;
  provisionalLimit: number;
}

/** Quota checkpoint written before a provider call (design §2.5, F3). Both
 *  high-water marks only ever rise. */
export async function checkpointQuota(
  journal: D1Database,
  journalFence: string,
  cp: QuotaCheckpoint,
): Promise<boolean> {
  const result = await journal
    .prepare(
      `INSERT INTO quota_checkpoints (provider, period_key, used_high_water, provisional_high_water,
         hard_limit, planning_limit, provisional_limit, at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ${NOW_MS} WHERE ${gate.replace("?", "?8")}
       ON CONFLICT (provider, period_key) DO UPDATE SET
         used_high_water = MAX(used_high_water, excluded.used_high_water),
         provisional_high_water = MAX(provisional_high_water, excluded.provisional_high_water),
         hard_limit = excluded.hard_limit, planning_limit = excluded.planning_limit,
         provisional_limit = excluded.provisional_limit, at = excluded.at`,
    )
    .bind(cp.provider, cp.periodKey, cp.usedHighWater, cp.provisionalHighWater,
      cp.hardLimit, cp.planningLimit, cp.provisionalLimit, journalFence)
    .run();
  return result.meta.changes > 0;
}
