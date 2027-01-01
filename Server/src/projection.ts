// Monitoring projection (Phase 2 §6.5–6.6, §5.5 pending-link admission).
// `watchlist_associations.effective_monitoring` is the demand cache #26 scans.
// Every write that can change the answer sets a new projection_token; a
// projection that read before such a write finds the token changed and
// commits nothing, so the projection can be late, never silently stale.

import { getFlags } from "./config";
import { readJournalFlagsUncached } from "./journal";
import { guardedBatch, openContext, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import type { Env } from "./env";
import { admissionStatements, eligibleSql, PENDING_LINK_TTL_MS } from "./entitlements/links";
import { computePlan, GRACE_MS, statusConfirmedExpiry, type PlanResult } from "./entitlements/plan";
import { RANDOM_TOKEN } from "./security/sql";

export const FREE_LIMIT = 3; // WatchlistLimitPolicy
const ALL_BUT_DELETED = ["active", "provisional", "reset", "suspended", "quarantined"] as const;

interface InstallationRow {
  id: string;
  status: string;
  class: string | null;
  credential_generation: number;
  provisional_expires_at: number | null;
  projection_token: string | null;
  app_transaction_id: string | null;
}

interface AssociationRow {
  show_id: number;
  state: string;
  added_at: number;
  effective_monitoring: number;
  validation: string | null;
}

/** §6.5: Plus → every active association; Free → the active set if ≤ 3,
 *  otherwise the three oldest by addedAt, ties by show ID. */
export function eligibleShows(associations: { show_id: number; state: string; added_at: number }[], plus: boolean): number[] {
  const active = associations.filter((a) => a.state === "active");
  if (plus || active.length <= FREE_LIMIT) return active.map((a) => a.show_id);
  return [...active].sort((a, b) => a.added_at - b.added_at || a.show_id - b.show_id).slice(0, FREE_LIMIT).map((a) => a.show_id);
}

export type ProjectionOutcome = "committed" | "stale" | "skipped";

export async function projectInstallation(
  env: Env,
  installationId: string,
  options: { ctx?: WriteContext; beforeCommit?: () => Promise<void> } = {},
): Promise<ProjectionOutcome> {
  const db = env.DB;
  // A fresh context would read the current fence, so it must never be opened
  // during a runbook (review L4); callers with a request pass theirs.
  if (!options.ctx && (await readJournalFlagsUncached(env.JOURNAL)).maintenanceMode) return "skipped";
  const ctx = options.ctx ?? await openContext(db);
  const flags = await getFlags(db);
  for (let round = 0; round < 2; round++) {
    const inst = await db.prepare(
      `SELECT id, status, class, credential_generation, provisional_expires_at, projection_token, app_transaction_id,
              ${NOW_MS} AS now
         FROM installations WHERE id = ?`,
    ).bind(installationId).first<InstallationRow & { now: number }>();
    if (!inst || inst.status === "deleted") return "skipped";
    const now = inst.now;
    const guard = {
      id: inst.id, generation: inst.credential_generation, allowedStatuses: ALL_BUT_DELETED,
      extraWhere: "projection_token IS ?", extraParams: [inst.projection_token],
    };

    // Pending links whose entitlement is now verified (F7, R4): admission in
    // an ordered batch, re-checking eligibility and the Apple Account inside it.
    const live = inst.status === "active" || inst.status === "provisional";
    const { results: pending } = await db.prepare(
      `SELECT entitlement_kind AS kind, entitlement_id AS id, app_transaction_id AS atid, created_at
         FROM pending_links WHERE installation_id = ?`,
    ).bind(installationId).all<{ kind: "subscription" | "complimentary"; id: string; atid: string | null; created_at: number }>();
    const expired = pending.filter((p) => p.created_at < now - PENDING_LINK_TTL_MS);
    const candidates: typeof pending = [];
    for (const p of pending) {
      if (!live || expired.includes(p)) continue;
      // The link's Apple Account must still be the installation's (R4).
      if ((p.atid ?? null) !== (inst.app_transaction_id ?? null)) continue;
      const eligible = await db.prepare(`SELECT ${eligibleSql(p.kind)} AS ok`).bind(p.kind, p.id).first<{ ok: number }>();
      if (eligible?.ok === 1) candidates.push(p);
    }
    if (candidates.length > 0 || expired.length > 0) {
      const outcome = await guardedBatch(db, ctx, (g) => [
        ...expired.map((p) => db.prepare(
          `DELETE FROM pending_links WHERE entitlement_kind = ? AND entitlement_id = ? AND installation_id = ? AND ${g.where}`,
        ).bind(p.kind, p.id, installationId)),
        ...candidates.flatMap((p) => admissionStatements(db, g.where,
          { kind: p.kind, entitlementId: p.id, installationId, appTransactionId: p.atid })),
      ], {
        // The Apple Account is re-checked inside the batch, in the guard (R4).
        installation: {
          ...guard, extraWhere: "projection_token IS ? AND app_transaction_id IS ?",
          extraParams: [inst.projection_token, inst.app_transaction_id],
        },
      });
      if (!outcome.ok) return "stale";
      continue; // admission changed the token; read again
    }

    const restoreRefreshUntil = flags.restoreRefreshUntil;
    const { inputs, result } = await computePlan(db, installationId, now, restoreRefreshUntil);
    const { results: associations } = await db.prepare(
      `SELECT a.show_id, a.state, a.added_at, a.effective_monitoring, s.validation
         FROM watchlist_associations a LEFT JOIN shows s ON s.id = a.show_id WHERE a.installation_id = ?`,
    ).bind(installationId).all<AssociationRow>();
    const allowed = inst.status === "active" ||
      (inst.status === "provisional" && (inst.provisional_expires_at ?? 0) > now && flags.provisionalEnabled);
    const eligible = new Set(allowed ? eligibleShows(associations, result.plan === "plus") : []);
    const target = (a: AssociationRow) => (eligible.has(a.show_id) && a.validation !== "invalid" ? 1 : 0);
    const turnsOff = associations.some((a) => a.effective_monitoring === 1 && target(a) === 0);
    const on = associations.filter((a) => target(a) === 1).map((a) => a.show_id);
    // Whether the show would be monitored if it were valid (#26 §2.1).
    const eligibleIds = associations.filter((a) => eligible.has(a.show_id)).map((a) => a.show_id);
    const pin = graceToPin(result, inputs.subscriptions, now);
    const dueAt = Math.min(result.validUntil ?? now + 24 * 3_600_000, now + 24 * 3_600_000, ...(provisionalDue(inst, now)));

    await options.beforeCommit?.();
    const outcome = await guardedBatch(db, ctx, (g) => [
      db.prepare(
        `UPDATE watchlist_associations
            SET needs_fresh_state = CASE WHEN effective_monitoring = 1 AND show_id NOT IN (SELECT value FROM json_each(?2))
                                         THEN 1 ELSE needs_fresh_state END,
                monitored_since = CASE WHEN show_id NOT IN (SELECT value FROM json_each(?2)) THEN NULL
                                       WHEN effective_monitoring = 1 AND monitored_since IS NOT NULL THEN monitored_since
                                       ELSE ${NOW_MS} END,
                monitoring_id = CASE WHEN show_id NOT IN (SELECT value FROM json_each(?2)) THEN NULL
                                     WHEN effective_monitoring = 1 AND monitored_since IS NOT NULL AND monitoring_id IS NOT NULL THEN monitoring_id
                                     ELSE ${RANDOM_TOKEN} END,
                tracking_id = COALESCE(tracking_id, ${RANDOM_TOKEN}),
                eligible = CASE WHEN show_id IN (SELECT value FROM json_each(?3)) THEN 1 ELSE 0 END,
                effective_monitoring = CASE WHEN show_id IN (SELECT value FROM json_each(?2)) THEN 1 ELSE 0 END
          WHERE installation_id = ?1
            AND (effective_monitoring <> CASE WHEN show_id IN (SELECT value FROM json_each(?2)) THEN 1 ELSE 0 END
              OR eligible <> CASE WHEN show_id IN (SELECT value FROM json_each(?3)) THEN 1 ELSE 0 END
              -- Written by a build before #27 while it was being replaced.
              OR tracking_id IS NULL OR (monitoring_id IS NULL AND show_id IN (SELECT value FROM json_each(?2))))
            AND ${g.where}`,
      ).bind(installationId, JSON.stringify(on), JSON.stringify(eligibleIds)),
      db.prepare(
        `UPDATE installations SET effective_plan = ?2, plan_reason = ?3, projection_due_at = ?4,
                readiness_push_due_at = CASE WHEN ?5 = 1 THEN ${NOW_MS} ELSE readiness_push_due_at END
          WHERE id = ?1 AND ${g.where}`,
      ).bind(installationId, result.plan, result.reason, dueAt, turnsOff ? 1 : 0),
      ...(pin ? [db.prepare(
        // The 72-hour deadline is pinned once, at the effective expiry (§5.6).
        `INSERT INTO entitlement_counters (entitlement_kind, entitlement_id, uncertain_since)
         SELECT 'subscription', ?1, ?2 WHERE ${g.where}
         ON CONFLICT (entitlement_kind, entitlement_id) DO UPDATE SET uncertain_since = ?2
           WHERE entitlement_counters.uncertain_since IS NULL`,
      ).bind(pin.otid, pin.since)] : []),
    ], { installation: guard });
    return outcome.ok ? "committed" : "stale";
  }
  return "stale";
}

function provisionalDue(inst: InstallationRow, now: number): number[] {
  return inst.status === "provisional" && inst.provisional_expires_at !== null && inst.provisional_expires_at > now
    ? [inst.provisional_expires_at] : [];
}

/** When the derived grace is in use for the granting subscription and its
 *  deadline isn't pinned yet, pin it to the effective expiry. */
function graceToPin(
  result: PlanResult,
  subs: Map<string, import("./entitlements/plan").SubscriptionFacts>,
  now: number,
): { otid: string; since: number } | null {
  if (result.reason !== "verifying" || !result.grantedBy) return null;
  const s = subs.get(result.grantedBy.entitlementId);
  if (!s || s.uncertainSince !== null || !s.lastTx) return null;
  const effective = statusConfirmedExpiry(s); // H1: never a transaction fact alone
  if (effective <= 0 || effective > now || now >= effective + GRACE_MS) return null;
  return { otid: s.originalTransactionId, since: effective };
}

/** Projection cron (every minute): up to `limit` installations that are due. */
export async function runProjectionCron(env: Env, limit = 100): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM installations WHERE status <> 'deleted' AND projection_due_at <= ${NOW_MS}
      ORDER BY projection_due_at LIMIT ?`,
  ).bind(limit).all<{ id: string }>();
  if (results.length === 0 || (await readJournalFlagsUncached(env.JOURNAL)).maintenanceMode) return 0;
  const ctx = await openContext(env.DB);
  let done = 0;
  for (const r of results) {
    if ((await projectInstallation(env, r.id, { ctx })) === "committed") done++;
  }
  return done;
}
