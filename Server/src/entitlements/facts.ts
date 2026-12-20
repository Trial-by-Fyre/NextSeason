// Subscription facts merge (spec §4.2, Phase 2 §5.3). Upserts whose
// DO UPDATE … WHERE compares Apple's signed dates, so a stale fact never
// overwrites a newer one. Facts are plain data so they can be journaled as
// `apple_fact` payloads and merged again by replay (§4.1, F9).

import { NOW_MS } from "../db/sql";
import { bumpProjection } from "../security/sql";

export interface TxFact {
  transactionId: string;
  originalTransactionId: string;
  environment: string;
  productId: string;
  purchaseDate: number;
  expiresDate: number | null;
  revocationDate: number | null;
  isUpgraded: boolean;
  signedDate: number;
  /** A verified REFUND_REVERSED notification for this transaction. */
  reversal?: boolean;
}

export interface RenewalFact {
  originalTransactionId: string;
  autoRenewStatus: number | null;
  expirationIntent: number | null;
  isInBillingRetryPeriod: boolean | null;
  gracePeriodExpiresDate: number | null;
  signedDate: number;
  source: "notification" | "api";
}

export interface StatusFact {
  originalTransactionId: string;
  status: number;
  lastTransactionId: string;
  /** Notification: its signedDate. Lookup: the embedded signedRenewalInfo's
   *  signedDate (§5.3 rule 3; Sandbox check P2-69). */
  orderKey: number;
  source: "notification" | "lookup";
  /** Lookup only: sub_status.version read before calling Apple (F6). */
  expectedVersion?: number;
  /** The verified last transaction is unrevoked, not superseded and unexpired
   *  (or in Apple's grace): an affirmative status. */
  affirmative: boolean;
}

export interface FactSet {
  transactions: TxFact[];
  renewals: RenewalFact[];
  statuses: StatusFact[];
}

export const emptyFacts = (): FactSet => ({ transactions: [], renewals: [], statuses: [] });

const INACTIVE = "(2, 3, 5)";
/** NULL-safe MAX for two nullable columns/expressions. */
const nmax = (a: string, b: string) => `(CASE WHEN ${a} IS NULL THEN ${b} WHEN ${b} IS NULL THEN ${a} ELSE MAX(${a}, ${b}) END)`;

export const REVOKED = (t: string) =>
  `(${t}.revocation_signed_at IS NOT NULL AND COALESCE(${t}.reversal_signed_at, 0) <= ${t}.revocation_signed_at)`;

/** SQL predicate: the subscription is verified Plus right now (§5.5, F7). */
export function verifiedPlusSql(otidExpr: string): string {
  return `EXISTS (SELECT 1 FROM sub_status s JOIN sub_transactions t ON t.transaction_id = s.last_transaction_id
      LEFT JOIN sub_renewal r ON r.original_transaction_id = s.original_transaction_id
     WHERE s.original_transaction_id = ${otidExpr} AND s.status IN (1, 4) AND s.confirmed_inactive_at IS NULL
       AND NOT ${REVOKED("t")} AND t.is_upgraded = 0
       AND (t.expires_date > ${NOW_MS} OR (s.status = 4 AND r.grace_period_expires_date > ${NOW_MS})))`;
}

export function subjectsOf(facts: FactSet): string[] {
  const ids = new Set<string>();
  for (const t of facts.transactions) ids.add(t.originalTransactionId);
  for (const r of facts.renewals) ids.add(r.originalTransactionId);
  for (const s of facts.statuses) ids.add(s.originalTransactionId);
  return [...ids];
}

export function factsFor(facts: FactSet, otid: string): FactSet {
  return {
    transactions: facts.transactions.filter((t) => t.originalTransactionId === otid),
    renewals: facts.renewals.filter((r) => r.originalTransactionId === otid),
    statuses: facts.statuses.filter((s) => s.originalTransactionId === otid),
  };
}

/**
 * Facts that end or restore access (F9): a revocation, a refund reversal, a
 * confirmed-inactive status, or an affirmative status that would clear one.
 * These are merged through runJournaled as `apple_fact`.
 */
export function endsOrRestoresAccess(facts: FactSet): boolean {
  return facts.transactions.some((t) => t.revocationDate !== null || t.reversal === true) ||
    facts.statuses.some((s) => [2, 3, 5].includes(s.status) || s.affirmative);
}

/**
 * Statements merging one fact set. `mode: 'replay'` drops the lookup version
 * check: replay re-merges under the signed-date ordering alone.
 */
export function mergeStatements(
  db: D1Database,
  where: string,
  facts: FactSet,
  mode: "live" | "replay" = "live",
): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (const t of facts.transactions) {
    const revSigned = t.revocationDate !== null ? t.signedDate : null;
    const reversalSigned = t.reversal ? t.signedDate : null;
    out.push(db.prepare(
      `INSERT INTO sub_transactions (transaction_id, original_transaction_id, environment, product_id,
         purchase_date, expires_date, expires_signed_at, revocation_date, revocation_signed_at,
         reversal_signed_at, is_upgraded, first_seen_signed_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?7 WHERE ${where}
       ON CONFLICT (transaction_id) DO UPDATE SET
         expires_date = CASE WHEN excluded.expires_signed_at > COALESCE(sub_transactions.expires_signed_at, -1)
                             THEN excluded.expires_date ELSE sub_transactions.expires_date END,
         expires_signed_at = ${nmax("sub_transactions.expires_signed_at", "excluded.expires_signed_at")},
         revocation_date = CASE WHEN excluded.revocation_signed_at IS NOT NULL
                                 AND excluded.revocation_signed_at >= COALESCE(sub_transactions.revocation_signed_at, -1)
                             THEN excluded.revocation_date ELSE sub_transactions.revocation_date END,
         revocation_signed_at = ${nmax("sub_transactions.revocation_signed_at", "excluded.revocation_signed_at")},
         reversal_signed_at = ${nmax("sub_transactions.reversal_signed_at", "excluded.reversal_signed_at")},
         is_upgraded = MAX(sub_transactions.is_upgraded, excluded.is_upgraded)`,
    ).bind(
      t.transactionId, t.originalTransactionId, t.environment, t.productId, t.purchaseDate,
      t.expiresDate, t.signedDate, t.revocationDate, revSigned, reversalSigned, t.isUpgraded ? 1 : 0,
    ));
  }
  for (const r of facts.renewals) {
    out.push(db.prepare(
      `INSERT INTO sub_renewal (original_transaction_id, auto_renew_status, expiration_intent,
         is_in_billing_retry, grace_period_expires_date, signed_at, source)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${where}
       ON CONFLICT (original_transaction_id) DO UPDATE SET
         auto_renew_status = excluded.auto_renew_status, expiration_intent = excluded.expiration_intent,
         is_in_billing_retry = excluded.is_in_billing_retry,
         grace_period_expires_date = excluded.grace_period_expires_date,
         signed_at = excluded.signed_at, source = excluded.source
       WHERE excluded.signed_at > sub_renewal.signed_at
          OR (excluded.signed_at = sub_renewal.signed_at AND excluded.source = 'notification' AND sub_renewal.source = 'api')`,
    ).bind(
      r.originalTransactionId, r.autoRenewStatus, r.expirationIntent,
      r.isInBillingRetryPeriod === null ? null : r.isInBillingRetryPeriod ? 1 : 0,
      r.gracePeriodExpiresDate, r.signedDate, r.source,
    ));
  }
  for (const s of facts.statuses) {
    const versionCheck = mode === "live" && s.source === "lookup" && s.expectedVersion !== undefined;
    if (versionCheck) {
      // A status changed while this lookup was in flight: keep only its signed
      // facts and look up again (F6). Runs before the status statement.
      out.push(db.prepare(
        `UPDATE apple_lookups SET refresh_required = 1
          WHERE original_transaction_id = ?1
            AND COALESCE((SELECT version FROM sub_status WHERE original_transaction_id = ?1), 0) <> ?2 AND ${where}`,
      ).bind(s.originalTransactionId, s.expectedVersion));
    }
    const affirmative = s.affirmative && (s.status === 1 || s.status === 4) ? 1 : 0;
    out.push(db.prepare(
      `INSERT INTO sub_status (original_transaction_id, status, status_signed_at, last_transaction_id,
         confirmed_inactive_at, version, status_order_key, status_source)
       SELECT ?1, ?2, ?3, ?4, CASE WHEN ?2 IN ${INACTIVE} THEN ${NOW_MS} END, 1, ?3, ?5
        WHERE ${where} ${versionCheck ? "AND ?7 = 0" : ""}
       ON CONFLICT (original_transaction_id) DO UPDATE SET
         status = excluded.status, status_signed_at = excluded.status_signed_at,
         last_transaction_id = excluded.last_transaction_id,
         status_order_key = excluded.status_order_key, status_source = excluded.status_source,
         version = sub_status.version + 1,
         confirmed_inactive_at = CASE
           WHEN excluded.status IN ${INACTIVE} THEN COALESCE(sub_status.confirmed_inactive_at, ${NOW_MS})
           WHEN ?6 = 1 THEN NULL
           ELSE sub_status.confirmed_inactive_at END
       WHERE (excluded.status_order_key > COALESCE(sub_status.status_order_key, sub_status.status_signed_at)
          OR (excluded.status_order_key = COALESCE(sub_status.status_order_key, sub_status.status_signed_at)
              AND excluded.status IN ${INACTIVE} AND sub_status.status NOT IN ${INACTIVE}))
         ${versionCheck ? "AND sub_status.version = ?7" : ""}`,
    ).bind(
      s.originalTransactionId, s.status, s.orderKey, s.lastTransactionId,
      s.source === "notification" ? "notification" : "lookup", affirmative,
      ...(versionCheck ? [s.expectedVersion] : []),
    ));
    if (affirmative) {
      // An authoritative affirmative status signed after a revocation of the
      // same transaction reinstates it (spec rule 3), and clears the pinned
      // grace deadline (§5.6), but only if this status is the one now stored.
      const applied = `EXISTS (SELECT 1 FROM sub_status WHERE original_transaction_id = ?1
        AND status_order_key = ?2 AND last_transaction_id = ?3 AND status IN (1, 4))`;
      if (s.source === "lookup") {
        out.push(db.prepare(
          `UPDATE sub_transactions SET reversal_signed_at = ${nmax("reversal_signed_at", "?2")}
            WHERE transaction_id = ?3 AND revocation_signed_at IS NOT NULL AND revocation_signed_at < ?2
              AND ${applied} AND ${where}`,
        ).bind(s.originalTransactionId, s.orderKey, s.lastTransactionId));
      }
      out.push(db.prepare(
        `UPDATE entitlement_counters SET uncertain_since = NULL
          WHERE entitlement_kind = 'subscription' AND entitlement_id = ?1 AND ${applied} AND ${where}`,
      ).bind(s.originalTransactionId, s.orderKey, s.lastTransactionId));
    }
  }
  for (const otid of subjectsOf(facts)) {
    // A revocation of the transaction that currently grants access confirms
    // inactivity (§5.3). An earlier period's refund doesn't.
    out.push(db.prepare(
      `UPDATE sub_status SET confirmed_inactive_at = COALESCE(confirmed_inactive_at, ${NOW_MS}), version = version + 1
        WHERE original_transaction_id = ? AND confirmed_inactive_at IS NULL
          AND EXISTS (SELECT 1 FROM sub_transactions t WHERE t.transaction_id = sub_status.last_transaction_id
                       AND ${REVOKED("t")}) AND ${where}`,
    ).bind(otid));
    out.push(bumpProjection(db, where,
      `SELECT installation_id FROM entitlement_links WHERE entitlement_kind = 'subscription' AND entitlement_id = ?1
       UNION SELECT installation_id FROM pending_links WHERE entitlement_kind = 'subscription' AND entitlement_id = ?1`,
      otid));
  }
  return out;
}
