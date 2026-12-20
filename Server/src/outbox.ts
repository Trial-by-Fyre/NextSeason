// Outbox → Queue dispatch, consumers, DLQ and sweeper (design §5).
//
// Invariant: an outbox row is never deleted by a downstream failure. It ends
// `done`, or it is `dead` or `parked` with an alert, waiting for replay.

import {
  GuardFailedError, guardedBatch, openContext, readAll, type Usage, type WriteContext,
} from "./db/guarded";
import { NOW_MS, newId, sqlId } from "./db/sql";
import { clearJournalCache, getJournalFlags, readJournalFlagsUncached } from "./journal";
import { errorCode, log } from "./log";
import { raiseAlert } from "./ops";

export interface DispatchMessage {
  outboxId: string;
  kind: string;
  /** The dispatcher's ctx.fence, never a value stored on the row (H3). */
  fence: string;
  /** The dispatch attempt this message belongs to (F4). */
  dispatchId: string;
}

export interface OutboxRow {
  id: string;
  kind: string;
  ref_key: string;
  state: string;
  attempts: number;
}

/** A handler failure that retrying can't fix (bad payload, unknown kind). */
export class PermanentError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Database effects a handler wants recorded. They commit in the same guarded
 * batch as `state = 'done'`, gated on `condition` (guard + execution claim),
 * so a duplicate delivery can never apply them twice (F6).
 */
export type HandlerEffects = (condition: string) => D1PreparedStatement[];

/** Performs external effects, then returns its database effects (if any). */
export type Handler = (
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  row: OutboxRow,
) => Promise<HandlerEffects | void>;

export const LEASE_MS = 60_000;
export const CLAIM_LIMIT = 50;
/** Execution claim length: the consumer's time budget and writer deadline. */
export const RUN_CLAIM_MS = 10 * 60 * 1000;
/** Consumer retry delays in seconds; must match the sweeper's expectations. */
export const RETRY_DELAYS_S = [60, 300, 900, 3600, 3600];
/** Margin added to every expected_by so a live message is rarely resent. */
export const EXPECTED_MARGIN_MS = 30 * 60 * 1000;
/** First expectation after enqueue: covers the initial delivery window. */
export const ENQUEUED_EXPECTATION_MS = 3 * 60 * 60 * 1000;
export const MAX_SWEEPS = 6;

/**
 * Claims due rows, sends them, then marks them enqueued. Each call is one
 * dispatch attempt with its own ID (F4, L4). Safe to run concurrently: each
 * row is leased by one dispatcher at a time, and a row a consumer already
 * finished is never regressed (H5).
 */
export async function dispatch(
  deps: { db: D1Database; queue: Queue<DispatchMessage> },
  ctx: WriteContext,
  hooks: { afterSend?: () => Promise<void> } = {},
): Promise<{ sent: number }> {
  const { db, queue } = deps;
  const attempt = newId();
  const claim = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE outbox SET state = 'leased', lease_owner = ?1, dispatch_id = ?1, lease_until = ${NOW_MS} + ?2
        WHERE id IN (
          SELECT id FROM (SELECT id FROM outbox WHERE state = 'pending' AND next_attempt_at <= ${NOW_MS}
                           ORDER BY next_attempt_at LIMIT ?3)
          UNION ALL
          SELECT id FROM (SELECT id FROM outbox WHERE state = 'leased' AND lease_until < ${NOW_MS}
                           ORDER BY lease_until LIMIT ?3)
          LIMIT ?3)
          AND ${g.where}`,
    ).bind(attempt, LEASE_MS, CLAIM_LIMIT),
  ]);
  if (!claim.ok) return { sent: 0 };

  const rows = await readAll<{ id: string; kind: string }>(
    ctx,
    db.prepare(`SELECT id, kind FROM outbox WHERE lease_owner = ? AND state = 'leased'`).bind(attempt),
  );
  if (rows.length === 0) return { sent: 0 };

  try {
    await queue.sendBatch(
      rows.map((r) => ({ body: { outboxId: r.id, kind: r.kind, fence: ctx.fence, dispatchId: attempt } })),
    );
  } catch (error) {
    log("dispatch_send_failed", { code: errorCode(error), count: rows.length });
    await guardedBatch(db, ctx, (g) => [
      db.prepare(
        `UPDATE outbox SET state = 'pending', lease_owner = NULL, lease_until = NULL, dispatch_id = NULL,
           attempts = attempts + 1,
           next_attempt_at = ${NOW_MS} + MIN((1 << MIN(attempts, 7)) * 30000, 3600000),
           last_error_code = 'send_failed'
          WHERE lease_owner = ?1 AND state = 'leased' AND ${g.where}`,
      ).bind(attempt),
    ]);
    return { sent: 0 };
  }
  await hooks.afterSend?.();

  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE outbox SET state = 'enqueued', enqueued_at = ${NOW_MS},
         expected_by = ${NOW_MS} + ?2, lease_owner = NULL, lease_until = NULL
        WHERE lease_owner = ?1 AND state = 'leased' AND ${g.where}`,
    ).bind(attempt, ENQUEUED_EXPECTATION_MS),
  ]);
  return { sent: rows.length };
}

/** Uncached fence read for consumer decisions (H3). */
async function currentFence(db: D1Database): Promise<string | undefined> {
  const row = await db.prepare(`SELECT value FROM config WHERE key = 'fence'`).first<{ value: string }>();
  return row?.value;
}

/** Cached maintenance check, confirmed uncached before dropping (L3). */
async function inMaintenance(journal: D1Database): Promise<boolean> {
  if (!(await getJournalFlags(journal)).maintenanceMode) return false;
  clearJournalCache();
  return (await readJournalFlagsUncached(journal)).maintenanceMode;
}

function wellFormed(body: unknown): body is DispatchMessage {
  const b = body as Partial<DispatchMessage> | null;
  return !!b && typeof b.outboxId === "string" && typeof b.fence === "string" &&
    typeof b.dispatchId === "string" && typeof b.kind === "string";
}

export type ConsumeResult = "done" | "dropped" | "retry" | "parked" | "skipped" | "busy";

type ConsumerDeps = { db: D1Database; journal: D1Database };

/** Main-queue consumer. Every message gets its own context and is acked or
 *  retried individually; an unexpected error retries only that message (M5). */
export async function consume(
  deps: ConsumerDeps,
  batch: MessageBatch<DispatchMessage>,
  handlers: Record<string, Handler>,
  usage?: Usage,
): Promise<ConsumeResult[]> {
  const outcomes: ConsumeResult[] = [];
  for (const message of batch.messages) {
    outcomes.push(await guardMessage(message, () => consumeOne(deps, message, handlers, usage)));
  }
  return outcomes;
}

async function guardMessage(
  message: Message<DispatchMessage>,
  run: () => Promise<ConsumeResult>,
): Promise<ConsumeResult> {
  try {
    return await run();
  } catch (error) {
    log("consume_error", { code: errorCode(error) });
    message.retry({ delaySeconds: RETRY_DELAYS_S[0] });
    return "retry";
  }
}

async function consumeOne(
  deps: ConsumerDeps,
  message: Message<DispatchMessage>,
  handlers: Record<string, Handler>,
  usage?: Usage,
): Promise<ConsumeResult> {
  const { db, journal } = deps;
  const body = message.body;
  if (!wellFormed(body)) {
    log("consume_discard", { reason: "malformed" });
    message.ack();
    return "dropped";
  }

  // Maintenance: ack and drop. The row is re-dispatched after maintenance, so
  // waiting never spends max_retries (H4).
  if (await inMaintenance(journal)) {
    message.ack();
    return "dropped";
  }
  const ctx = await openContext(db);
  try {
    if (ctx.fence !== body.fence) {
      log("consume_fenced", { kind: body.kind });
      message.ack();
      return "dropped";
    }

    // Execution claim (F6), scoped to this dispatch attempt (F4).
    const claim = await guardedBatch(db, ctx, (g) => [
      db.prepare(
        `UPDATE outbox SET run_owner = ?1, run_until = ${NOW_MS} + ?2, last_activity_at = ${NOW_MS}
          WHERE id = ?3 AND dispatch_id = ?4 AND state NOT IN ('done','dead','parked')
            AND (run_owner IS NULL OR run_until < ${NOW_MS}) AND ${g.where}
          RETURNING id, kind, ref_key, state, attempts`,
      ).bind(ctx.owner, RUN_CLAIM_MS, body.outboxId, body.dispatchId),
    ]);
    if (!claim.ok) return dropOrRetry(message, claim.reason);
    const row = claim.results[0]!.results[0] as OutboxRow | undefined;
    if (!row) {
      const current = await db
        .prepare(
          `SELECT state, dispatch_id, run_until - ${NOW_MS} AS remaining FROM outbox WHERE id = ?`,
        )
        .bind(body.outboxId)
        .first<{ state: string; dispatch_id: string | null; remaining: number | null }>();
      const live = current && current.dispatch_id === body.dispatchId &&
        !["done", "dead", "parked"].includes(current.state);
      if (!live) {
        message.ack(); // finished, or a stale attempt (F4)
        return "skipped";
      }
      // Another delivery of this attempt is running; look again after it.
      const wait = Math.ceil(Math.max(current.remaining ?? 0, 0) / 1000) + 5;
      message.retry({ delaySeconds: Math.min(Math.max(wait, 30), 900) });
      return "busy";
    }

    const holdsRun = `EXISTS (SELECT 1 FROM outbox WHERE id = ${sqlId(row.id)} AND run_owner = ${sqlId(ctx.owner)})`;
    try {
      const handler = handlers[row.kind];
      if (!handler) throw new PermanentError("unknown_kind");
      const effects = await handler(deps, ctx, row);
      const done = await guardedBatch(db, ctx, (g) => [
        ...(effects ? effects(`${g.where} AND ${holdsRun}`) : []),
        db.prepare(
          `UPDATE outbox SET state = 'done', done_at = ${NOW_MS}, run_owner = NULL, run_until = NULL,
             lease_owner = NULL, lease_until = NULL
            WHERE id = ?1 AND run_owner = ?2 AND state <> 'done' AND ${g.where}`,
        ).bind(row.id, ctx.owner),
      ]);
      if (!done.ok) return dropOrRetry(message, done.reason);
      if (done.results[done.results.length - 1]!.meta.changes === 0) {
        // Claim lost (ran past run_until); whoever holds it now finishes.
        message.retry({ delaySeconds: RETRY_DELAYS_S[0] });
        return "retry";
      }
      message.ack();
      return "done";
    } catch (error) {
      if (error instanceof GuardFailedError) return dropOrRetry(message, error.reason);
      if (error instanceof PermanentError) {
        await guardedBatch(db, ctx, (g) => [
          db.prepare(
            `UPDATE outbox SET state = 'parked', last_error_code = ?, run_owner = NULL, run_until = NULL
              WHERE id = ? AND run_owner = ? AND state <> 'done' AND ${g.where}`,
          ).bind(error.code, row.id, ctx.owner),
        ]);
        await raiseAlert(db, ctx, `outbox_parked:${row.kind}`, "warning");
        message.ack();
        return "parked";
      }
      const delay = RETRY_DELAYS_S[Math.min(message.attempts - 1, RETRY_DELAYS_S.length - 1)]!;
      // Release the claim and push expected_by past this retry, scoped to this
      // attempt, so the sweeper doesn't resend a live message (H5, F4).
      await guardedBatch(db, ctx, (g) => [
        db.prepare(
          `UPDATE outbox SET last_activity_at = ${NOW_MS}, last_error_code = ?1,
             run_owner = NULL, run_until = NULL,
             expected_by = MAX(COALESCE(expected_by, 0), ${NOW_MS} + ?2)
            WHERE id = ?3 AND dispatch_id = ?4 AND run_owner = ?5 AND ${g.where}`,
        ).bind(errorCode(error), delay * 1000 + EXPECTED_MARGIN_MS, row.id, body.dispatchId, ctx.owner),
      ]);
      log("consume_retry", { kind: row.kind, attempt: message.attempts, code: errorCode(error) });
      message.retry({ delaySeconds: delay });
      return "retry";
    }
  } finally {
    addUsage(usage, ctx);
  }
}

function dropOrRetry(message: Message<DispatchMessage>, reason: string): ConsumeResult {
  if (reason === "fenced") {
    message.ack(); // a restore or runbook superseded this timeline (L5)
    return "dropped";
  }
  message.retry({ delaySeconds: RETRY_DELAYS_S[0] });
  return "retry";
}

function addUsage(total: Usage | undefined, ctx: WriteContext): void {
  if (!total) return;
  total.rowsRead += ctx.usage.rowsRead;
  total.rowsWritten += ctx.usage.rowsWritten;
}

/** DLQ consumer: same checks, then marks dead, scoped to the attempt (H3, F4). */
export async function consumeDeadLetters(
  deps: ConsumerDeps,
  batch: MessageBatch<DispatchMessage>,
  usage?: Usage,
): Promise<ConsumeResult[]> {
  const { db, journal } = deps;
  const outcomes: ConsumeResult[] = [];
  for (const message of batch.messages) {
    outcomes.push(await guardMessage(message, async () => {
      const body = message.body;
      if (!wellFormed(body) || (await inMaintenance(journal)) || (await currentFence(db)) !== body.fence) {
        message.ack();
        return "dropped";
      }
      const ctx = await openContext(db);
      try {
        const outcome = await guardedBatch(db, ctx, (g) => [
          db.prepare(
            `UPDATE outbox SET state = 'dead', last_activity_at = ${NOW_MS}
              WHERE id = ? AND dispatch_id = ? AND state NOT IN ('done', 'dead') AND ${g.where}`,
          ).bind(body.outboxId, body.dispatchId),
        ]);
        if (!outcome.ok) return dropOrRetry(message, outcome.reason);
        if ((outcome.results[0]?.meta.changes ?? 0) === 0) {
          message.ack(); // finished, or a superseded attempt
          return "skipped";
        }
        await raiseAlert(db, ctx, `outbox_dead:${body.kind}`, "critical");
        message.ack();
        return "parked";
      } finally {
        addUsage(usage, ctx);
      }
    }));
  }
  return outcomes;
}

/**
 * Sweeper (every 5 min). Recovers rows whose message was lost, dropped,
 * expired or never sent. `ignoreExpectedBy` is used once when maintenance
 * ends, because consumers dropped messages during it (design §2.6 step 7).
 */
export async function sweep(
  deps: { db: D1Database; queue: Queue<DispatchMessage> },
  ctx: WriteContext,
  options: { ignoreExpectedBy?: boolean; dispatchEnabled?: boolean } = {},
): Promise<{ reset: number; parked: number; sent: number }> {
  const { db } = deps;
  const expectedClause = options.ignoreExpectedBy ? "1" : `expected_by < ${NOW_MS}`;
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE outbox SET state = 'parked', last_error_code = 'sweep_limit', dispatch_id = NULL
        WHERE id IN (SELECT id FROM outbox WHERE state = 'enqueued' AND ${expectedClause}
                       AND sweeps >= ?1 LIMIT 200)
          AND (run_until IS NULL OR run_until < ${NOW_MS})
          AND ${g.where}`,
    ).bind(MAX_SWEEPS),
    db.prepare(
      `UPDATE outbox SET state = 'pending', sweeps = sweeps + 1, attempts = attempts + 1,
         next_attempt_at = ${NOW_MS}, expected_by = NULL, dispatch_id = NULL
        WHERE id IN (SELECT id FROM outbox WHERE state = 'enqueued' AND ${expectedClause} LIMIT 200)
          AND (run_until IS NULL OR run_until < ${NOW_MS})
          AND ${g.where}`,
    ),
  ]);
  const parked = outcome.ok ? outcome.results[0]!.meta.changes : 0;
  const reset = outcome.ok ? outcome.results[1]!.meta.changes : 0;
  if (parked > 0) await raiseAlert(db, ctx, "outbox_parked:sweep_limit", "warning");

  const sent = options.dispatchEnabled === false ? 0 : (await dispatch(deps, ctx)).sent;
  return { reset, parked, sent };
}

/** Alert checks for the 5-minute cron (L17: quiet when dispatch is off). */
export async function outboxHealth(
  db: D1Database,
  ctx: WriteContext,
  options: { dispatchEnabled: boolean; maintenance: boolean },
): Promise<void> {
  if (options.dispatchEnabled && !options.maintenance) {
    const oldest = await db
      .prepare(
        `SELECT ${NOW_MS} - MIN(created_at) AS age FROM outbox WHERE state IN ('pending','leased')`,
      )
      .first<{ age: number | null }>();
    if ((oldest?.age ?? 0) > 15 * 60 * 1000) await raiseAlert(db, ctx, "outbox_pending_age", "warning");
  }
  const problems = await db
    .prepare(`SELECT state, COUNT(*) AS n FROM outbox WHERE state IN ('dead','parked') GROUP BY state`)
    .all<{ state: string; n: number }>();
  for (const { state, n } of problems.results) {
    if (n > 0) await raiseAlert(db, ctx, `outbox_${state}_present`, state === "dead" ? "critical" : "warning");
  }
}

/** Operator replay (scripts/ops/replay-outbox.sh calls the same SQL). */
export async function replay(
  db: D1Database,
  ctx: WriteContext,
  selector: { id: string } | { state: "dead" | "parked" },
): Promise<number> {
  const where = "id" in selector ? "id = ?1" : "state = ?1";
  const value = "id" in selector ? selector.id : selector.state;
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE outbox SET state = 'pending', attempts = 0, sweeps = 0, next_attempt_at = ${NOW_MS},
         expected_by = NULL, lease_owner = NULL, lease_until = NULL, dispatch_id = NULL,
         run_owner = NULL, run_until = NULL
        WHERE ${where} AND state IN ('dead','parked') AND ${g.where}`,
    ).bind(value),
  ]);
  return outcome.ok ? outcome.results[0]!.meta.changes : 0;
}

