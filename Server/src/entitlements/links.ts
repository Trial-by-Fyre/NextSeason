// Link admission (spec §4.4, Phase 2 §5.5): ordered conditional statements in
// one guarded batch, so exactly one branch applies and concurrent admissions
// for the last slot serialize. Pending links (F7) and D25-2 live-status
// counting are part of every step.

import { NOW_MS, newId, prepareNumbered } from "../db/sql";
import { bumpProjection, DAY_MS } from "../security/sql";
import { verifiedPlusSql } from "./facts";

export const MAX_EFFECTIVE = 10;
export const MAX_DISPLACEMENTS_7D = 3;
export const SANDBOX_STORE_BUILD_CAP = 20;
export const PENDING_LINK_TTL_MS = 90 * DAY_MS;

export interface AdmissionRequest {
  kind: "subscription" | "complimentary";
  entitlementId: string;
  installationId: string;
  appTransactionId: string | null;
}

const LIVE = `('active','provisional')`;

/** The entitlement currently grants verified Plus (subscription) or is an
 *  approved, unrevoked claim (complimentary). Evaluated inside the batch. */
export function eligibleSql(kind: string): string {
  return kind === "subscription"
    ? verifiedPlusSql("?2")
    : `EXISTS (SELECT 1 FROM complimentary_claims WHERE id = ?2 AND status = 'approved' AND revoked_at IS NULL)`;
}

/** SQL predicate: Apple hasn't bound this subscription (any signed
 *  transaction or renewal info) to an Apple Account other than `atidExpr`
 *  (Q2). With no binding, or a NULL `atidExpr`, it holds (compatibility). */
export function noConflictingAccountSql(otidExpr: string, atidExpr: string): string {
  return `(NOT EXISTS (SELECT 1 FROM sub_transactions WHERE original_transaction_id = ${otidExpr}
      AND app_transaction_id IS NOT NULL AND app_transaction_id <> ${atidExpr})
    AND NOT EXISTS (SELECT 1 FROM sub_renewal WHERE original_transaction_id = ${otidExpr}
      AND app_transaction_id IS NOT NULL AND app_transaction_id <> ${atidExpr}))`;
}

/** SQL predicate on a link alias `l` joined to its installation `i`: the link
 *  still belongs to the account Apple binds its subscription to (Q2). A link
 *  that doesn't neither grants Plus nor holds a slot. */
export function linkAccountOkSql(l: string, i: string): string {
  return `(${l}.entitlement_kind <> 'subscription'
    OR ${noConflictingAccountSql(`${l}.entitlement_id`, `COALESCE(${l}.app_transaction_id, ${i}.app_transaction_id)`)})`;
}

/**
 * Admission statements. Parameters are always bound as
 * ?1 kind, ?2 entitlement, ?3 installation, ?4 app_transaction_id, ?5 displacement row ID.
 * The requester's status, class and attestation are read inside the batch.
 */
export function admissionStatements(db: D1Database, where: string, req: AdmissionRequest): D1PreparedStatement[] {
  const dispId = newId();
  const params = [req.kind, req.entitlementId, req.installationId, req.appTransactionId, dispId];
  const q = (sql: string) => prepareNumbered(db, sql, params);
  const eligible = eligibleSql(req.kind);
  const requesterEffective = `EXISTS (SELECT 1 FROM entitlement_links WHERE entitlement_kind = ?1
      AND entitlement_id = ?2 AND installation_id = ?3 AND state = 'effective')`;
  // H2: the requester's Apple Account is checked inside this batch, so an
  // account change committed by a concurrent request is always seen. Q2: a
  // subscription Apple has bound to a different account never links.
  const accountOk = `EXISTS (SELECT 1 FROM installations WHERE id = ?3 AND app_transaction_id IS ?4)`
    + (req.kind === "subscription" ? ` AND ${noConflictingAccountSql("?2", "?4")}` : "");
  const requesterLive = `EXISTS (SELECT 1 FROM installations WHERE id = ?3 AND status IN ${LIVE}) AND ${accountOk}`;
  const liveEffective = `(SELECT COUNT(*) FROM entitlement_links l JOIN installations i ON i.id = l.installation_id
      WHERE l.entitlement_kind = ?1 AND l.entitlement_id = ?2 AND l.state = 'effective'
        AND i.status IN ${LIVE} AND l.installation_id <> ?3 AND ${linkAccountOkSql("l", "i")})`;
  // beta: sandbox_store_build installations are capped at 20 holding links (§5.5).
  const sandboxOk = `(COALESCE((SELECT class FROM installations WHERE id = ?3), '') <> 'sandbox_store_build'
      OR (SELECT COUNT(DISTINCT l.installation_id) FROM entitlement_links l JOIN installations i ON i.id = l.installation_id
           WHERE l.state = 'effective' AND i.class = 'sandbox_store_build' AND l.installation_id <> ?3) < ${SANDBOX_STORE_BUILD_CAP})`;
  const attested = `EXISTS (SELECT 1 FROM installations WHERE id = ?3 AND status = 'active' AND class <> 'provisional')`;
  const recentDisplacements = `(SELECT COUNT(*) FROM link_displacements WHERE entitlement_kind = ?1
      AND entitlement_id = ?2 AND at > ${NOW_MS} - ${7 * DAY_MS})`;
  const upsertLink = (state: "effective" | "displaced", condition: string) =>
    q(
      `INSERT INTO entitlement_links (entitlement_kind, entitlement_id, installation_id, app_transaction_id,
         state, linked_at, last_seen_at, flagged)
       SELECT ?1, ?2, ?3, ?4, '${state}', ${NOW_MS}, ${NOW_MS}, ${state === "displaced" ? 1 : 0}
        WHERE ${where} AND ${condition}
       ON CONFLICT (entitlement_kind, entitlement_id, installation_id) DO UPDATE SET
         state = excluded.state, last_seen_at = excluded.last_seen_at, flagged = excluded.flagged,
         app_transaction_id = COALESCE(excluded.app_transaction_id, entitlement_links.app_transaction_id)`,
    );

  return [
    // 0. Already effective: refresh last_seen_at; no slot, no displacement.
    q(
      `UPDATE entitlement_links SET last_seen_at = ${NOW_MS}
        WHERE entitlement_kind = ?1 AND entitlement_id = ?2 AND installation_id = ?3
          AND state = 'effective' AND ${where}`,
    ),
    // 1. Under the limit: effective.
    upsertLink("effective",
      `${requesterLive} AND ${eligible} AND ${sandboxOk} AND NOT ${requesterEffective} AND ${liveEffective} < ${MAX_EFFECTIVE}`),
    // 2. At the limit, attested requester, under 3 displacements in 7 days:
    //    the least-recently-seen live effective link is displaced.
    q(
      `INSERT INTO link_displacements (id, entitlement_kind, entitlement_id, at, displaced_installation_id, admitted_installation_id)
       SELECT ?5, ?1, ?2, ${NOW_MS},
              (SELECT l.installation_id FROM entitlement_links l JOIN installations i ON i.id = l.installation_id
                WHERE l.entitlement_kind = ?1 AND l.entitlement_id = ?2 AND l.state = 'effective'
                  AND i.status IN ${LIVE} AND l.installation_id <> ?3 AND ${linkAccountOkSql("l", "i")}
                ORDER BY i.last_contact_at ASC, l.installation_id ASC LIMIT 1),
              ?3
        WHERE ${where} AND ${requesterLive} AND ${attested} AND ${eligible} AND ${sandboxOk}
          AND NOT ${requesterEffective} AND ${liveEffective} >= ${MAX_EFFECTIVE}
          AND ${recentDisplacements} < ${MAX_DISPLACEMENTS_7D}`,
    ),
    q(
      `UPDATE installations SET projection_token = lower(hex(randomblob(16))), projection_due_at = ${NOW_MS}
        WHERE id = (SELECT displaced_installation_id FROM link_displacements WHERE id = ?5)
          AND ${where}`,
    ),
    q(
      `UPDATE entitlement_links SET state = 'displaced', flagged = 1
        WHERE entitlement_kind = ?1 AND entitlement_id = ?2
          AND installation_id = (SELECT displaced_installation_id FROM link_displacements WHERE id = ?5)
          AND ${where}`,
    ),
    upsertLink("effective", `EXISTS (SELECT 1 FROM link_displacements WHERE id = ?5)`),
    // 3. Otherwise eligible but no slot: displaced and flagged.
    upsertLink("displaced", `${requesterLive} AND ${eligible} AND NOT ${requesterEffective}`),
    // Not verified Plus yet (F7): a pending link only, unless a link exists.
    q(
      `INSERT INTO pending_links (entitlement_kind, entitlement_id, installation_id, app_transaction_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ${NOW_MS}
        WHERE ${where} AND ${requesterLive} AND NOT ${eligible}
          AND NOT EXISTS (SELECT 1 FROM entitlement_links WHERE entitlement_kind = ?1 AND entitlement_id = ?2
                           AND installation_id = ?3)
       ON CONFLICT (entitlement_kind, entitlement_id, installation_id) DO UPDATE SET
         app_transaction_id = excluded.app_transaction_id`,
    ),
    // Admitted (any state): the pending link has served its purpose.
    q(
      `DELETE FROM pending_links WHERE entitlement_kind = ?1 AND entitlement_id = ?2 AND installation_id = ?3
          AND EXISTS (SELECT 1 FROM entitlement_links WHERE entitlement_kind = ?1 AND entitlement_id = ?2
                       AND installation_id = ?3) AND ${where}`,
    ),
    q(
      `UPDATE installations SET projection_token = lower(hex(randomblob(16))), projection_due_at = ${NOW_MS}
        WHERE id = ?3 AND ${where}`,
    ),
  ];
}

/**
 * Account change (spec §4.1, complete submissions only): every link and
 * pending link created under a different app_transaction_id goes.
 */
export function unlinkOtherAccounts(db: D1Database, where: string, installationId: string, appTransactionId: string): D1PreparedStatement[] {
  return [
    bumpProjection(db, where,
      `SELECT l2.installation_id FROM entitlement_links l1 JOIN entitlement_links l2
          ON l2.entitlement_kind = l1.entitlement_kind AND l2.entitlement_id = l1.entitlement_id
       WHERE l1.installation_id = ?1 AND l1.app_transaction_id IS NOT NULL AND l1.app_transaction_id <> ?2`,
      installationId, appTransactionId),
    db.prepare(
      `DELETE FROM entitlement_links WHERE installation_id = ? AND app_transaction_id IS NOT NULL
          AND app_transaction_id <> ? AND ${where}`,
    ).bind(installationId, appTransactionId),
    db.prepare(
      `DELETE FROM pending_links WHERE installation_id = ? AND app_transaction_id IS NOT NULL
          AND app_transaction_id <> ? AND ${where}`,
    ).bind(installationId, appTransactionId),
  ];
}
