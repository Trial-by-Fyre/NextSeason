// Owner requests (Phase 2 §3.7, F4, R3). `scripts/ops/security-op.sh` inserts
// one row into the journal DB's owner_requests with a fresh request_id and
// op_id; this job executes it atomically through runJournaled, with the same
// op_id on every retry. A claim is a compare-and-set lease; an abandoned claim
// is reclaimed after it expires. A second execution can't happen: journal.op_id
// is UNIQUE and security_ops.op_id is the primary key.

import { openContext, type WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import type { Env } from "../env";
import { readJournalFlagsUncached, runJournaled } from "../journal";
import { log } from "../log";
import { buildMotnPayload, MOTN_ACTIONS, motnConfigRefusal, NEEDS_DETAIL } from "../motn/actions";
import { CONFIG_KEYS, SWITCHES, effectStatements, type Payload } from "./catalog";

const CLAIM_MS = 5 * 60 * 1000;

export const OWNER_ACTIONS = new Set([
  "suspended", "unsuspended", "reset", "rotation_required", "complimentary_approved", "complimentary_rejected",
  "complimentary_revoked", "slot_reassigned", "displacement_reset", "config_set", "purged",
  ...Object.keys(MOTN_ACTIONS),
]);

interface RequestRow {
  request_id: string;
  op_id: string;
  action: string;
  subject: string;
  args_json: string;
  review_of_seq: number | null;
}

type Built = { ok: true; payload: Payload; generation?: number } | { ok: false; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reads the subject state the payload needs, with the main fence (§2.2).
 *  Preconditions that can be checked up front refuse here; the effect
 *  statements re-check inside the transaction. */
async function buildPayload(env: Env, ctx: WriteContext, r: RequestRow): Promise<Built> {
  const db = env.DB;
  const args = JSON.parse(r.args_json) as Payload;
  const [kind, ...rest] = r.subject.split(":");
  const id = rest.join(":");
  const fenceOk = async () => {
    const f = await db.prepare(`SELECT value FROM config WHERE key = 'fence'`).first<{ value: string }>();
    return f?.value === ctx.fence;
  };
  if (!(await fenceOk())) return { ok: false, reason: "fenced" };
  if (r.review_of_seq !== null) return { ok: true, payload: args }; // review: the original payload
  if (r.action in MOTN_ACTIONS) return buildMotnPayload(env, r.subject, r.action, args);
  if (kind === "inst") {
    if (!UUID.test(id)) return { ok: false, reason: "bad_subject" };
    const inst = await db.prepare(
      `SELECT status, class, credential_verifier, credential_generation FROM installations WHERE id = ?`,
    ).bind(id).first<{ status: string; class: string | null; credential_verifier: string | null; credential_generation: number }>();
    if (!inst || inst.status === "deleted") return { ok: false, reason: "no_installation" };
    const base = { installationId: id, verifier: inst.credential_verifier, generation: inst.credential_generation };
    switch (r.action) {
      case "suspended":
        // Only live installations are suspended: unsuspension restores the
        // live status by class, so suspending a reset or quarantined
        // installation would revive it later (review M1).
        if (inst.status !== "active" && inst.status !== "provisional") return { ok: false, reason: "not_live" };
        return { ok: true, payload: { ...base, priorStatus: inst.status } };
      case "unsuspended":
        if (inst.status !== "suspended") return { ok: false, reason: "not_suspended" };
        return { ok: true, payload: { installationId: id, priorStatus: inst.class === "provisional" ? "provisional" : "active" } };
      case "reset":
        return { ok: true, payload: { ...base, generation: inst.credential_generation + 1 }, generation: inst.credential_generation + 1 };
      case "rotation_required":
        return { ok: true, payload: { installationId: id } };
      case "purged":
        return { ok: true, payload: { installationId: id, generation: inst.credential_generation } };
    }
  }
  if (kind === "claim") {
    const claim = await db.prepare(
      `SELECT id, app_transaction_id, claim_code, claimed_at, status, revoked_at FROM complimentary_claims WHERE id = ?`,
    ).bind(id).first<{ id: string; app_transaction_id: string; claim_code: string; claimed_at: number; status: string; revoked_at: number | null }>();
    if (!claim) return { ok: false, reason: "no_claim" };
    const payload = { claimId: claim.id, appTransactionId: claim.app_transaction_id, claimCode: claim.claim_code, claimedAt: claim.claimed_at };
    switch (r.action) {
      case "complimentary_approved":
        if (claim.revoked_at !== null || !["pending", "approved"].includes(claim.status)) return { ok: false, reason: "claim_not_pending" };
        return { ok: true, payload };
      case "complimentary_rejected":
        if (claim.status !== "pending") return { ok: false, reason: "claim_not_pending" };
        return { ok: true, payload: { claimId: claim.id } };
      case "complimentary_revoked":
        return { ok: true, payload };
    }
  }
  if (kind === "ent") {
    const [entKind, ...entRest] = id.split(":");
    const entitlementId = entRest.join(":");
    if ((entKind !== "subscription" && entKind !== "complimentary") || !entitlementId) return { ok: false, reason: "bad_subject" };
    if (r.action === "slot_reassigned") {
      const from = args.fromInstallation, to = args.toInstallation;
      if (typeof from !== "string" || typeof to !== "string" || !UUID.test(from) || !UUID.test(to)) return { ok: false, reason: "bad_args" };
      return { ok: true, payload: { kind: entKind, entitlementId, fromInstallation: from, toInstallation: to } };
    }
    if (r.action === "displacement_reset") return { ok: true, payload: { kind: entKind, entitlementId } };
  }
  if (kind === "config" && r.action === "config_set") {
    const value = args.value;
    if (!CONFIG_KEYS.has(id) || typeof value !== "string") return { ok: false, reason: "bad_config" };
    if ((id.startsWith("push_") || id.startsWith("reminder_")) && !/^\d{1,3}$/.test(value)) return { ok: false, reason: "bad_value" };
    if (SWITCHES.has(id) && value !== "0" && value !== "1") return { ok: false, reason: "bad_value" };
    if (id === "push_rollout_percent" && Number(value) > 100) return { ok: false, reason: "bad_value" };
    const refusal = await motnConfigRefusal(env, id, value);
    if (refusal) return { ok: false, reason: refusal };
    const prev = await db.prepare(`SELECT value FROM config WHERE key = ?`).bind(id).first<{ value: string }>();
    return { ok: true, payload: { key: id, value, previous: prev?.value ?? null } };
  }
  return { ok: false, reason: "unsupported" };
}

/** These effects check their conditions again inside the transaction. Without a
 *  recorded result, the state had changed since the request was built. */
async function changedNothing(journal: D1Database, r: RequestRow): Promise<boolean> {
  if (!NEEDS_DETAIL.has(r.action)) return false;
  const row = await journal.prepare(`SELECT detail_json FROM journal WHERE op_id = ? AND outcome = 'committed'`)
    .bind(r.op_id).first<{ detail_json: string | null }>();
  return row !== null && row.detail_json === null;
}

export interface OwnerJobOptions {
  limit?: number;
  /** Fault injection between claim and execution (P2-45, P2-48). */
  afterClaim?: (r: RequestRow) => Promise<void>;
}

export async function runOwnerRequests(env: Env, options: OwnerJobOptions = {}): Promise<Record<string, number>> {
  const journal = env.JOURNAL;
  const tally: Record<string, number> = {};
  const flags = await readJournalFlagsUncached(journal);
  const step = await journal.prepare(`SELECT runbook_step FROM flags WHERE id = 1`).first<{ runbook_step: number }>();
  if (flags.maintenanceMode || step?.runbook_step !== 0) return tally; // never during maintenance (P2-30)
  const gate = `(SELECT maintenance_mode FROM flags WHERE id = 1) = 0 AND (SELECT runbook_step FROM flags WHERE id = 1) = 0
    AND (SELECT journal_fence FROM flags WHERE id = 1) = '${flags.journalFence.replace(/'/g, "''")}'`;
  const { results } = await journal.prepare(
    `SELECT request_id, op_id, action, subject, args_json, review_of_seq FROM owner_requests
      WHERE state = 'requested' OR (state = 'claimed' AND claim_until < ${NOW_MS})
      ORDER BY requested_at LIMIT ?`,
  ).bind(options.limit ?? 10).all<RequestRow>();
  const worker = crypto.randomUUID();
  const finish = (r: RequestRow, state: "done" | "refused" | "failed" | "requested", result: Record<string, unknown>) =>
    journal.prepare(
      `UPDATE owner_requests SET state = ?2, result_json = ?3, finished_at = CASE WHEN ?2 = 'requested' THEN NULL ELSE ${NOW_MS} END,
              claimed_by = CASE WHEN ?2 = 'requested' THEN NULL ELSE claimed_by END,
              claim_until = CASE WHEN ?2 = 'requested' THEN NULL ELSE claim_until END
        WHERE request_id = ?1 AND state = 'claimed' AND claimed_by = ?4 AND ${gate}`,
    ).bind(r.request_id, state, JSON.stringify(result), worker).run();

  for (const r of results) {
    const claimed = await journal.prepare(
      `UPDATE owner_requests SET state = 'claimed', claimed_by = ?2, claim_until = ${NOW_MS} + ?3, attempts = attempts + 1
        WHERE request_id = ?1 AND (state = 'requested' OR (state = 'claimed' AND claim_until < ${NOW_MS})) AND ${gate}`,
    ).bind(r.request_id, worker, CLAIM_MS).run();
    if (claimed.meta.changes === 0) continue; // another job has it
    await options.afterClaim?.(r);
    const count = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);
    if (!OWNER_ACTIONS.has(r.action)) {
      await finish(r, "refused", { reason: "unknown_action" });
      count("refused");
      continue;
    }
    // Resume: did this op_id already run? (lost CLI response, crashed job)
    const prior = await journal.prepare(`SELECT outcome, seq FROM journal WHERE op_id = ?`).bind(r.op_id)
      .first<{ outcome: string; seq: number }>();
    if (prior) {
      if (prior.outcome === "committed" && (await changedNothing(journal, r))) {
        await finish(r, "refused", { reason: "state_changed" });
        count("refused");
      } else if (prior.outcome === "committed") { await finish(r, "done", { opId: r.op_id, seq: prior.seq }); count("done"); }
      else if (prior.outcome === "failed") { await finish(r, "failed", { opId: r.op_id, reason: "batch_failed" }); count("failed"); }
      else { await finish(r, "requested", { reason: "pending" }); count("waiting"); }
      continue;
    }
    const ctx = await openContext(env.DB);
    const built = await buildPayload(env, ctx, r);
    if (!built.ok) {
      await finish(r, built.reason === "fenced" ? "requested" : "refused", { reason: built.reason });
      count("refused");
      continue;
    }
    const entry = {
      subject: r.subject, action: r.action, payload: built.payload,
      ...(built.generation !== undefined ? { credentialGeneration: built.generation } : {}),
    };
    const outcome = await runJournaled({ db: env.DB, journal }, ctx, entry, (g, [opId]) =>
      effectStatements({ db: env.DB, where: g.where, opId: opId!, subject: r.subject, backend: env.BACKEND, mode: "live" },
        r.action, built.payload), {
      journalFence: flags.journalFence,
      opIds: [r.op_id],
      ...(r.review_of_seq !== null ? { notAfter: { subject: r.subject, seq: r.review_of_seq } } : {}),
    });
    if (outcome.ok && (await changedNothing(journal, r))) {
      await finish(r, "refused", { reason: "state_changed" });
      count("refused");
    } else if (outcome.ok) {
      await finish(r, "done", { opId: r.op_id });
      count("done");
    } else if (outcome.reason === "subject_busy") {
      await finish(r, "requested", { reason: "subject_busy" }); // retried next run
      count("waiting");
    } else if (outcome.reason === "superseded") {
      const later = await journal.prepare(
        `SELECT op_id, action, seq FROM journal WHERE subject = ? AND outcome = 'committed' AND seq > ? ORDER BY seq LIMIT 5`,
      ).bind(r.subject, r.review_of_seq).all();
      await finish(r, "refused", { reason: "superseded", later: later.results });
      count("refused");
    } else {
      await finish(r, outcome.reason === "duplicate_op" ? "requested" : "failed", { opId: r.op_id, reason: outcome.reason });
      count("failed");
      log("owner_request_failed", { reason: outcome.reason });
    }
  }
  return tally;
}
