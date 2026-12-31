// Lifecycle and retention jobs (Phase 2 §10). Daily, bounded batches.

import type { Flags } from "./config";
import { mustCommit, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import type { Env } from "./env";
import { readJournalFlagsUncached, runJournaled } from "./journal";
import { log } from "./log";
import { purge, type Rule } from "./retention";
import { effectStatements } from "./security/catalog";
import { DAY_MS, RANDOM_TOKEN } from "./security/sql";

const olderThan = (days: number) => `${NOW_MS} - ${days * DAY_MS}`;
const B = 500;

export const PHASE2_RULES: Rule[] = [
  {
    name: "link_displacements",
    statements: (db, where) => [db.prepare(
      `DELETE FROM link_displacements WHERE id IN (SELECT id FROM link_displacements WHERE at < ${olderThan(30)} LIMIT ${B}) AND ${where}`,
    )],
  },
  {
    name: "pending_links",
    statements: (db, where) => [db.prepare(
      `DELETE FROM pending_links WHERE rowid IN (SELECT rowid FROM pending_links WHERE created_at < ${olderThan(90)} LIMIT ${B}) AND ${where}`,
    )],
  },
  {
    // Pending claims expire after 90 days; the app may resubmit (§5.9).
    name: "pending_claims",
    statements: (db, where) => [db.prepare(
      `UPDATE complimentary_claims SET status = 'expired', decided_at = ${NOW_MS}
        WHERE id IN (SELECT id FROM complimentary_claims WHERE status = 'pending' AND claimed_at < ${olderThan(90)} LIMIT ${B})
          AND ${where}`,
    )],
  },
  {
    // Facts of subscriptions with no links whose newest fact is 90 days old
    // (#18: entitlement records only as required). Status last, so a partial
    // run never leaves orphaned transactions without being retried.
    name: "subscription_facts",
    statements: (db, where) => {
      const stale = `SELECT o.otid FROM (SELECT DISTINCT original_transaction_id AS otid FROM sub_transactions) o
        WHERE NOT EXISTS (SELECT 1 FROM entitlement_links WHERE entitlement_kind = 'subscription' AND entitlement_id = o.otid)
          AND NOT EXISTS (SELECT 1 FROM pending_links WHERE entitlement_kind = 'subscription' AND entitlement_id = o.otid)
          AND COALESCE((SELECT MAX(MAX(COALESCE(expires_signed_at, 0), first_seen_signed_at, COALESCE(revocation_signed_at, 0)))
                          FROM sub_transactions WHERE original_transaction_id = o.otid), 0) < ${olderThan(90)}
          AND COALESCE((SELECT status_signed_at FROM sub_status WHERE original_transaction_id = o.otid), 0) < ${olderThan(90)}
        LIMIT ${B}`;
      return [
        db.prepare(`DELETE FROM sub_renewal WHERE original_transaction_id IN (${stale}) AND ${where}`),
        db.prepare(`DELETE FROM sub_status WHERE original_transaction_id IN (${stale}) AND ${where}`),
        db.prepare(`DELETE FROM apple_lookups WHERE original_transaction_id IN (${stale}) AND ${where}`),
        db.prepare(`DELETE FROM entitlement_counters WHERE entitlement_kind = 'subscription' AND entitlement_id IN (${stale}) AND ${where}`),
        db.prepare(`DELETE FROM sub_transactions WHERE original_transaction_id IN (${stale}) AND ${where}`),
      ];
    },
  },
];

/** Provisional installations older than 7 days with no token and no accepted
 *  non-empty Watchlist expire now (spec §2.5, Phase 2 §3.3). */
export async function expireUnusedProvisional(db: D1Database, ctx: WriteContext): Promise<number> {
  const [r] = await mustCommit(db, ctx, (g) => [db.prepare(
    `UPDATE installations SET provisional_expires_at = ${NOW_MS}, projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
      WHERE id IN (SELECT id FROM installations WHERE status = 'provisional' AND provisional_expires_at > ${NOW_MS}
                     AND created_at < ${olderThan(7)}
                     AND NOT EXISTS (SELECT 1 FROM apns_tokens t WHERE t.installation_id = installations.id)
                     AND NOT (current_revision > 0 AND EXISTS (SELECT 1 FROM watchlist_associations a
                                                                WHERE a.installation_id = installations.id))
                   LIMIT ${B})
        AND ${g.where}`,
  )]);
  return r?.meta.changes ?? 0;
}

/**
 * Orphan purge (§10): active, provisional or reset installations with no
 * usable token, where 90 days (beta: 30) have passed since the later of the
 * last contact and the token becoming unusable. Journaled `purged`, one
 * operation each; the guard re-checks the contact time so a device that just
 * made contact isn't purged.
 */
export async function purgeOrphans(env: Env, ctx: WriteContext, limit = 50): Promise<number> {
  const db = env.DB;
  const days = env.BACKEND === "beta" ? 30 : 90;
  const cutoffSql = olderThan(days);
  const { results } = await db.prepare(
    `SELECT id, credential_generation, status FROM installations i
      WHERE status IN ('active','provisional','reset')
        AND MAX(last_contact_at, COALESCE(token_unusable_since, 0)) < ${cutoffSql}
        AND NOT EXISTS (SELECT 1 FROM apns_tokens t WHERE t.installation_id = i.id
                         AND (t.disabled_version IS NULL OR t.disabled_version <> t.token_version)
                         AND t.authorization_status NOT IN ('denied','notDetermined'))
      ORDER BY last_contact_at LIMIT ?`,
  ).bind(limit).all<{ id: string; credential_generation: number; status: string }>();
  if (results.length === 0) return 0;
  const flags = await readJournalFlagsUncached(env.JOURNAL);
  if (flags.maintenanceMode) return 0;
  let purged = 0;
  for (const row of results) {
    const subject = `inst:${row.id}`;
    const payload = { installationId: row.id, generation: row.credential_generation };
    const outcome = await runJournaled({ db, journal: env.JOURNAL }, ctx, { subject, action: "purged", payload }, (g, [opId]) =>
      effectStatements({ db, where: g.where, opId: opId!, subject, backend: env.BACKEND, mode: "live" }, "purged", payload), {
      journalFence: flags.journalFence,
      installation: {
        id: row.id, generation: row.credential_generation, allowedStatuses: ["active", "provisional", "reset"],
        // Re-checked inside the batch: contact and a usable token (review L3).
        extraWhere: `MAX(last_contact_at, COALESCE(token_unusable_since, 0)) < ${cutoffSql}
          AND NOT EXISTS (SELECT 1 FROM apns_tokens t WHERE t.installation_id = installations.id
                           AND (t.disabled_version IS NULL OR t.disabled_version <> t.token_version)
                           AND t.authorization_status NOT IN ('denied','notDetermined'))`, extraParams: [],
      },
    });
    if (outcome.ok) purged++;
    else log("orphan_purge_skipped", { reason: outcome.reason });
  }
  return purged;
}

export async function runLifecycle(env: Env, ctx: WriteContext, _flags: Flags): Promise<Record<string, number>> {
  const totals = await purge(env.DB, ctx, { rules: PHASE2_RULES });
  totals.provisional_expired = await expireUnusedProvisional(env.DB, ctx);
  totals.orphans_purged = await purgeOrphans(env, ctx);
  return totals;
}
