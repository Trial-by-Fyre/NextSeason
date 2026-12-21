// Runbook step 4 replay by the Worker's runbook-window job (Phase 2 §4.3, F3,
// R2). Runs only while the journal says runbook_step = 3 and replay_state =
// 'requested' for the open restore, holding a compare-and-set lease. Every
// journal write is gated on that state and on this job's lease, so a job that
// overlaps a later step, another restore or another job writes nothing.

import { openContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import type { Env } from "../env";
import { operationCommittedAt, replayOperation } from "../journal";
import { log } from "../log";
import { actionDef, effectStatements, type Payload } from "./catalog";

export const REPLAY_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const LEASE_MS = 2 * 60 * 1000;

export type ReplayResult = "applied" | "skipped" | "not_applied_uncertain" | "error";

interface Candidate {
  seq: number;
  op_id: string;
  subject: string;
  action: string;
  outcome: string;
  payload_json: string;
  detail_json: string | null;
}

/** Candidate selection (F3): committed rows applied within the last 31 days,
 *  and every unreviewed uncertain row whatever its age, in seq order. */
export const CANDIDATES_SQL = `SELECT seq, op_id, subject, action, outcome, payload_json, detail_json FROM journal
  WHERE seq > ?1 AND ((outcome = 'committed' AND last_applied_at >= ${NOW_MS} - ${REPLAY_WINDOW_MS})
                      OR (outcome = 'uncertain' AND reviewed_at IS NULL))
  ORDER BY seq LIMIT ?2`;

const window = (owner: string) => `(SELECT maintenance_mode FROM flags WHERE id = 1) = 1
  AND (SELECT runbook_step FROM flags WHERE id = 1) = 3
  AND (SELECT replay_state FROM flags WHERE id = 1) = 'requested'
  AND (SELECT replay_restore_id FROM flags WHERE id = 1) = (SELECT runbook_restore_id FROM flags WHERE id = 1)
  AND (SELECT replay_lease_owner FROM flags WHERE id = 1) = '${owner}'
  AND (SELECT replay_lease_until FROM flags WHERE id = 1) > ${NOW_MS}`;

export interface ReplayRunOptions {
  budgetMs?: number;
  batch?: number;
  /** Fault injection: called after a candidate's main batch, before its
   *  journal bookkeeping (P2-67). Throwing simulates a crash. */
  afterMainBatch?: (c: Candidate) => Promise<void>;
}

export async function runReplayJob(env: Env, options: ReplayRunOptions = {}): Promise<"idle" | "progress" | "done" | "lost_lease"> {
  const journal = env.JOURNAL;
  const owner = crypto.randomUUID();
  const lease = await journal.prepare(
    `UPDATE flags SET replay_lease_owner = ?1, replay_lease_until = ${NOW_MS} + ?2
      WHERE id = 1 AND maintenance_mode = 1 AND runbook_step = 3 AND replay_state = 'requested'
        AND replay_restore_id = runbook_restore_id
        AND (replay_lease_until IS NULL OR replay_lease_until < ${NOW_MS})
     RETURNING replay_progress_seq, runbook_restore_id`,
  ).bind(owner, LEASE_MS).first<{ replay_progress_seq: number; runbook_restore_id: string }>();
  if (!lease) return "idle";
  const restoreId = lease.runbook_restore_id;
  let progress = lease.replay_progress_seq;
  const ctx = await openContext(env.DB);
  const deadline = Date.now() + (options.budgetMs ?? 60_000);
  const gate = window(owner);

  while (Date.now() < deadline) {
    const { results } = await journal.prepare(CANDIDATES_SQL).bind(progress, options.batch ?? 20).all<Candidate>();
    if (results.length === 0) {
      const done = await journal.prepare(
        `UPDATE flags SET replay_state = 'done', replay_lease_owner = NULL, replay_lease_until = NULL
          WHERE id = 1 AND ${gate}`,
      ).run();
      return done.meta.changes > 0 ? "done" : "lost_lease";
    }
    for (const c of results) {
      const payload = JSON.parse(c.payload_json) as Payload;
      let result: ReplayResult;
      if (c.outcome === "uncertain" && !actionDef(c.action).applyWhenUncertain(payload)) {
        result = "not_applied_uncertain"; // fail closed; listed for the owner's review
      } else {
        const r = await replayOperation(env.DB, ctx, { op_id: c.op_id, subject: c.subject, action: c.action }, (cond) =>
          effectStatements({ db: env.DB, where: cond, opId: c.op_id, subject: c.subject, backend: env.BACKEND, mode: "replay", detail: c.detail_json },
            c.action, payload));
        if (r !== "applied" && r !== "skipped") {
          log("replay_aborted", { reason: r });
          return "lost_lease";
        }
        result = r;
      }
      await options.afterMainBatch?.(c);
      // R2: bookkeeping from the durable receipt, for every candidate,
      // including skipped ones; progress advances only with it.
      const committedAt = result === "not_applied_uncertain" ? null : await operationCommittedAt(env.DB, c.op_id);
      const [, , advanced] = await journal.batch([
        journal.prepare(
          `UPDATE journal SET last_applied_at = MAX(COALESCE(last_applied_at, 0), ?2)
            WHERE seq = ?1 AND ?2 IS NOT NULL AND ${gate}`,
        ).bind(c.seq, committedAt),
        journal.prepare(
          `INSERT INTO replay_report (restore_id, seq, op_id, subject, action, result, at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ${NOW_MS} WHERE ${gate}
           ON CONFLICT (restore_id, seq) DO UPDATE SET result = CASE WHEN replay_report.result = 'applied'
             THEN 'applied' ELSE excluded.result END, at = excluded.at`,
        ).bind(restoreId, c.seq, c.op_id, c.subject, c.action, result),
        journal.prepare(
          `UPDATE flags SET replay_progress_seq = ?1, replay_lease_until = ${NOW_MS} + ?2 WHERE id = 1 AND ${gate}`,
        ).bind(c.seq, LEASE_MS),
      ]);
      if ((advanced?.meta.changes ?? 0) === 0) return "lost_lease";
      progress = c.seq;
    }
  }
  await journal.prepare(`UPDATE flags SET replay_lease_owner = NULL, replay_lease_until = NULL WHERE id = 1 AND ${gate}`).run();
  return "progress";
}
