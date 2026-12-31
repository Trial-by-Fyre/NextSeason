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

export type JournalRefusal = "journal_refused" | "subject_busy" | "superseded" | "duplicate_op";

export interface BeginOptions {
  /** Review submissions (F10, R3): refuse if a committed row on `subject`
   *  has a higher seq than the reviewed one. Checked in the same statement as
   *  the insert, so the pending row then locks the subject. */
  notAfter?: { subject: string; seq: number };
}

/** Step 1 of the write order: insert a pending row carrying the operation ID
 *  and the writer's deadline. Refused while the same subject has a pending
 *  row, so operations on one subject are strictly sequential (F2). */
export async function journalBegin(
  journal: D1Database,
  ctx: WriteContext,
  journalFence: string,
  opId: string,
  entry: JournalEntry,
  options: BeginOptions = {},
): Promise<{ ok: true; seq: number } | { ok: false; reason: JournalRefusal }> {
  const begun = await journalBeginMany(journal, ctx, journalFence, [{ opId, entry }], options);
  return begun.ok ? { ok: true, seq: begun.seqs[0]! } : begun;
}

/**
 * Several pending rows in one journal batch (R1): one row and op_id per
 * affected subject. Every insert carries the same condition (no pending row
 * on any of the subjects except this batch's own), so the rows are inserted
 * all together or not at all.
 */
export async function journalBeginMany(
  journal: D1Database,
  ctx: WriteContext,
  journalFence: string,
  items: { opId: string; entry: JournalEntry }[],
  options: BeginOptions = {},
): Promise<{ ok: true; seqs: number[] } | { ok: false; reason: JournalRefusal }> {
  if (items.length === 0) throw new Error("journalBeginMany needs at least one entry");
  const subjects = JSON.stringify(items.map((i) => i.entry.subject));
  const ops = JSON.stringify(items.map((i) => i.opId));
  const notAfter = options.notAfter
    ? `AND NOT EXISTS (SELECT 1 FROM journal WHERE subject = ?10 AND outcome = 'committed' AND seq > ?11)`
    : "";
  const statements = items.map(({ opId, entry }) =>
    journal
      .prepare(
        `INSERT INTO journal (op_id, at, subject, action, payload_json, credential_generation, deadline, outcome)
         SELECT ?1, ${NOW_MS}, ?2, ?3, ?4, ?5, ?6, 'pending'
          WHERE ${gate.replace("?", "?7")}
            AND NOT EXISTS (SELECT 1 FROM journal
                 WHERE subject IN (SELECT value FROM json_each(?8)) AND outcome = 'pending'
                   AND op_id NOT IN (SELECT value FROM json_each(?9)))
            ${notAfter}
         ON CONFLICT (op_id) DO NOTHING
         RETURNING seq`,
      )
      .bind(
        opId, entry.subject, entry.action, JSON.stringify(entry.payload),
        entry.credentialGeneration ?? null, ctx.deadline, journalFence, subjects, ops,
        ...(options.notAfter ? [options.notAfter.subject, options.notAfter.seq] : []),
      ),
  );
  const results = await journal.batch<{ seq: number }>(statements);
  const seqs = results.map((r) => r.results[0]?.seq);
  if (seqs.every((s) => s !== undefined)) return { ok: true, seqs: seqs as number[] };
  // Not all inserted. Undo any that were (can only happen with a duplicate
  // op_id among other entries), then classify.
  const inserted = seqs.filter((s): s is number => s !== undefined);
  if (inserted.length > 0) {
    await journal.prepare(
      `UPDATE journal SET outcome = 'failed', resolved_at = ${NOW_MS}
        WHERE seq IN (SELECT value FROM json_each(?)) AND outcome = 'pending'`,
    ).bind(JSON.stringify(inserted)).run();
  }
  return { ok: false, reason: await classifyRefusal(journal, items, options) };
}

async function classifyRefusal(
  journal: D1Database,
  items: { opId: string; entry: JournalEntry }[],
  options: BeginOptions,
): Promise<JournalRefusal> {
  const dup = await journal.prepare(
    `SELECT 1 AS d FROM journal WHERE op_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
  ).bind(JSON.stringify(items.map((i) => i.opId))).first();
  if (dup) return "duplicate_op";
  const busy = await journal
    .prepare(`SELECT 1 AS busy FROM journal
               WHERE subject IN (SELECT value FROM json_each(?)) AND outcome = 'pending' LIMIT 1`)
    .bind(JSON.stringify(items.map((i) => i.entry.subject)))
    .first<{ busy: number }>();
  if (busy) return "subject_busy";
  if (options.notAfter) {
    const later = await journal.prepare(
      `SELECT 1 AS l FROM journal WHERE subject = ? AND outcome = 'committed' AND seq > ? LIMIT 1`,
    ).bind(options.notAfter.subject, options.notAfter.seq).first();
    if (later) return "superseded";
  }
  return "journal_refused";
}

/** Step 3: resolve this writer's own rows. Never touches a row already
 *  resolved by the resolver. Returns false when it changed nothing. A
 *  committed row records when it was applied (F3). */
export async function journalFinish(
  journal: D1Database,
  seq: number | number[],
  outcome: "committed" | "failed",
  journalFence: string,
  /** seq → the operation's detail_json (H3), written with the outcome. */
  details: Record<number, string> = {},
): Promise<boolean> {
  const seqs = Array.isArray(seq) ? seq : [seq];
  const finish = journal
    .prepare(
      `UPDATE journal SET outcome = ?1, resolved_at = ${NOW_MS},
              last_applied_at = CASE WHEN ?1 = 'committed' THEN ${NOW_MS} ELSE last_applied_at END,
              detail_json = COALESCE(json_extract(?4, '$."' || seq || '"'), detail_json)
        WHERE seq IN (SELECT value FROM json_each(?2)) AND outcome = 'pending' AND ${gate.replace("?", "?3")}`,
    )
    .bind(outcome, JSON.stringify(seqs), journalFence, JSON.stringify(details));
  const withCheckpoint = Object.entries(details).filter(([, d]) => d.includes('"checkpoint"')).map(([s]) => Number(s));
  const [result] = await journal.batch([finish, ...withCheckpoint.map((s) => checkpointFromDetail(journal, s))]);
  return result!.meta.changes > 0;
}

/** The statement that records a committed operation in the main database. */
function securityOpStatement(db: D1Database, guard: Guard, opId: string, entry: JournalEntry) {
  return db.prepare(
    `INSERT INTO security_ops (op_id, subject, action, committed_at, guard_id)
     SELECT ?1, ?2, ?3, ${NOW_MS}, ?4 WHERE ${guard.where}`,
  ).bind(opId, entry.subject, entry.action, guard.id);
}

export type JournaledOutcome =
  | (BatchOutcome & { opId: string; opIds: string[] })
  | { ok: false; reason: JournalRefusal };

export interface JournaledOptions extends BeginOptions {
  installation?: InstallationGuard;
  /** The journal fence captured when the request opened its contexts (F2).
   *  When omitted it is read now (Phase 1 behavior). */
  journalFence?: string;
  /** Operation IDs fixed in advance (owner requests, R3), one per entry. */
  opIds?: string[];
}

/**
 * The whole write order (spec §2.8, design §2.7): pending rows, then one main
 * guarded batch that applies the mutation and records every operation ID,
 * then resolve. Only then may the caller acknowledge the client. `build`
 * receives the op IDs so effects can self-record (Phase 2 §4.1).
 */
export async function runJournaled(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  entries: JournalEntry | JournalEntry[],
  build: (guard: Guard, opIds: string[]) => D1PreparedStatement[],
  options: JournaledOptions = {},
): Promise<JournaledOutcome> {
  const { db, journal } = deps;
  const list = Array.isArray(entries) ? entries : [entries];
  let journalFence = options.journalFence;
  if (journalFence === undefined) {
    const flags = await readJournalFlagsUncached(journal);
    if (flags.maintenanceMode) return { ok: false, reason: "journal_refused" };
    journalFence = flags.journalFence;
  }
  const opIds = options.opIds ?? list.map(() => newId());
  if (opIds.length !== list.length) throw new Error("one op ID per journal entry");
  const begun = await journalBeginMany(
    journal, ctx, journalFence, list.map((entry, i) => ({ opId: opIds[i]!, entry })), options,
  );
  if (!begun.ok) return begun;
  // If the batch throws (for example a timeout after commit), the rows stay
  // pending and the resolver decides from security_ops once the writer's
  // deadline has passed.
  let dependentCount = 0;
  const outcome = await guardedBatch(db, ctx, (g) => {
    const statements = build(g, opIds);
    dependentCount = statements.length;
    // The receipts go first, so an effect can record its outcome detail on
    // its own receipt (H3), as replayOperation already orders them.
    return [...list.map((entry, i) => securityOpStatement(db, g, opIds[i]!, entry)), ...statements];
  }, options);
  const details: Record<number, string> = {};
  if (outcome.ok) {
    for (const [i, opId] of opIds.entries()) {
      const detail = (await operationReceipt(db, opId))?.detail;
      if (detail) details[begun.seqs[i]!] = detail;
    }
  }
  await journalFinish(journal, begun.seqs, outcome.ok ? "committed" : "failed", journalFence, details);
  if (!outcome.ok) return { ...outcome, opId: opIds[0]!, opIds };
  return { ok: true, results: outcome.results.slice(list.length, list.length + dependentCount), opId: opIds[0]!, opIds };
}

/** Did this specific operation commit in the main database? (F2) */
export async function operationCommitted(db: D1Database, opId: string): Promise<boolean> {
  return (await operationCommittedAt(db, opId)) !== null;
}

/** The receipt's commit time, or null when the operation isn't present. */
export async function operationCommittedAt(db: D1Database, opId: string): Promise<number | null> {
  return (await operationReceipt(db, opId))?.committedAt ?? null;
}

/** The receipt: commit time and the outcome detail its batch recorded (H3). */
export async function operationReceipt(db: D1Database, opId: string): Promise<{ committedAt: number; detail: string | null } | null> {
  const row = await db.prepare(`SELECT committed_at, detail_json FROM security_ops WHERE op_id = ?`).bind(opId)
    .first<{ committed_at: number; detail_json: string | null }>();
  return row ? { committedAt: row.committed_at, detail: row.detail_json } : null;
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
    const receipt = await operationReceipt(db, row.op_id);
    const committedAt = receipt?.committedAt ?? null;
    const detail = receipt?.detail ?? null;
    const outcome = committedAt !== null ? "committed" : "failed";
    await options.beforeDecide?.();
    const statement = options.runbookWindow
      ? journal
          .prepare(
            `UPDATE journal SET outcome = ?1, resolved_at = ${NOW_MS}, last_applied_at = ?4, detail_json = ?5
              WHERE seq = ?2 AND outcome = 'pending'
                AND (SELECT maintenance_mode FROM flags WHERE id = 1) = 1
                AND (SELECT runbook_step FROM flags WHERE id = 1) = 1
                AND (SELECT restore_detected_at FROM flags WHERE id = 1) IS NULL
                AND (SELECT journal_fence FROM flags WHERE id = 1) = ?3`,
          )
          .bind(outcome, row.seq, flags.journalFence, committedAt, detail)
      : journal
          .prepare(
            `UPDATE journal SET outcome = ?1, resolved_at = ${NOW_MS}, last_applied_at = ?4, detail_json = ?5
              WHERE seq = ?2 AND outcome = 'pending' AND ${gate.replace("?", "?3")}`,
          )
          .bind(outcome, row.seq, flags.journalFence, committedAt, detail);
    const [result] = await journal.batch([
      statement, ...(outcome === "committed" && detail?.includes('"checkpoint"') ? [checkpointFromDetail(journal, row.seq)] : []),
    ]);
    if (result!.meta.changes > 0) tally[outcome]++;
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

/** Journal retention (F11, Phase 2 F3): committed and failed rows 90 days
 *  after MAX(resolution, last application); uncertain rows 90 days after the
 *  owner's review, never before.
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
             SELECT seq FROM journal WHERE outcome IN ('committed','failed') AND resolved_at < ${NOW_MS} - ?1
               AND COALESCE(last_applied_at, 0) < ${NOW_MS} - ?1 LIMIT ?2)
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
  correctionEpoch?: number;
  providerUsedSeen?: number;
}

/** Quota checkpoint written before a provider call (design §2.5, F3). All
 *  high-water marks only ever rise, and only within the same correction epoch:
 *  after an owner's correction the databases must agree first (#26 §4.7). */
export async function checkpointQuota(
  journal: D1Database,
  journalFence: string,
  cp: QuotaCheckpoint,
): Promise<boolean> {
  const result = await journal
    .prepare(
      `INSERT INTO quota_checkpoints (provider, period_key, used_high_water, provisional_high_water,
         hard_limit, planning_limit, provisional_limit, at, correction_epoch, provider_used_seen)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ${NOW_MS}, ?9, ?10 WHERE ${gate.replace("?", "?8")}
       ON CONFLICT (provider, period_key) DO UPDATE SET
         used_high_water = MAX(used_high_water, excluded.used_high_water),
         provisional_high_water = MAX(provisional_high_water, excluded.provisional_high_water),
         hard_limit = excluded.hard_limit, planning_limit = excluded.planning_limit,
         provisional_limit = excluded.provisional_limit, at = excluded.at,
         provider_used_seen = MAX(provider_used_seen, excluded.provider_used_seen)
         WHERE quota_checkpoints.correction_epoch = excluded.correction_epoch`,
    )
    .bind(cp.provider, cp.periodKey, cp.usedHighWater, cp.provisionalHighWater,
      cp.hardLimit, cp.planningLimit, cp.provisionalLimit, journalFence, cp.correctionEpoch ?? 0, cp.providerUsedSeen ?? 0)
    .run();
  return result.meta.changes > 0;
}

/**
 * An owner's quota correction or handover puts its result in the operation's
 * detail as `checkpoint` (#26 §4.7). It is written in the same journal batch that
 * marks the operation committed, by the operation itself or by the resolver. It
 * may be lower than the old checkpoint, because its epoch is newer.
 */
function checkpointFromDetail(journal: D1Database, seq: number): D1PreparedStatement {
  const field = (name: string) => `json_extract(detail_json, '$.checkpoint.${name}')`;
  return journal.prepare(
    `INSERT INTO quota_checkpoints (provider, period_key, used_high_water, provisional_high_water, hard_limit, planning_limit,
       provisional_limit, at, correction_epoch, provider_used_seen)
     SELECT ${field("provider")}, ${field("periodKey")}, ${field("used")}, ${field("provisional")}, ${field("hard")}, ${field("planning")},
            ${field("provisionalLimit")}, ${NOW_MS}, ${field("epoch")}, ${field("seen")}
       FROM journal WHERE seq = ?1 AND outcome = 'committed' AND ${field("provider")} IS NOT NULL
     ON CONFLICT (provider, period_key) DO UPDATE SET
       used_high_water = excluded.used_high_water, provisional_high_water = excluded.provisional_high_water,
       hard_limit = excluded.hard_limit, planning_limit = excluded.planning_limit, provisional_limit = excluded.provisional_limit,
       at = excluded.at, correction_epoch = excluded.correction_epoch, provider_used_seen = excluded.provider_used_seen
       WHERE excluded.correction_epoch > quota_checkpoints.correction_epoch`,
  ).bind(seq);
}
