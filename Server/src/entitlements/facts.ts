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
  /** Apple Account binding from Apple's signed transaction info, when present (Q2). */
  appTransactionId?: string | null;
}

export interface RenewalFact {
  originalTransactionId: string;
  autoRenewStatus: number | null;
  expirationIntent: number | null;
  isInBillingRetryPeriod: boolean | null;
  gracePeriodExpiresDate: number | null;
  signedDate: number;
  source: "notification" | "api";
  /** Apple Account binding from Apple's signed renewal info (Q2). */
  appTransactionId?: string | null;
}

export interface StatusFact {
  originalTransactionId: string;
  status: number;
  lastTransactionId: string;
  /** Notification: its signedDate. Lookup: the lookup's start time on the
   *  database clock (R5, replacing signedRenewalInfo.signedDate; §5.3). */
  orderKey: number;
  /** Lookup only: signedDate of the transaction JWS that came with the status.
   *  Reinstating a refunded transaction needs this to be later than the
   *  revocation; the order key is our own clock and proves nothing about when
   *  Apple signed the evidence (spec §4.2 rule 3). */
  transactionSignedAt?: number;
  source: "notification" | "lookup";
  /** Lookup only: sub_status.version read before calling Apple (F6). */
  expectedVersion?: number;
  /** The verified last transaction is unrevoked, not superseded and unexpired
   *  (or in Apple's grace): an affirmative status. */
  affirmative: boolean;
  /** The last transaction's expiry as signed with this status (H1). Stored as
   *  sub_status.status_expires_date; only an accepted status moves it. */
  lastExpiresDate?: number | null;
  /** Notification type, when the source is a notification (M1). */
  notificationType?: string;
  /** Apple's billing grace end from the renewal info signed with this
   *  status (H1). Stored as sub_status.status_grace_expires_date. */
  graceExpiresDate?: number | null;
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

/** SQL predicate: the subscription is verified Plus right now (§5.5, F7).
 *  The expiry is the one confirmed by the accepted status, never a later
 *  transaction fact on its own (H1). */
export function verifiedPlusSql(otidExpr: string): string {
  return `EXISTS (SELECT 1 FROM sub_status s JOIN sub_transactions t ON t.transaction_id = s.last_transaction_id
     WHERE s.original_transaction_id = ${otidExpr} AND s.status IN (1, 4) AND s.confirmed_inactive_at IS NULL
       AND NOT ${REVOKED("t")} AND t.is_upgraded = 0
       AND (s.status_expires_date > ${NOW_MS} OR (s.status = 4 AND s.status_grace_expires_date > ${NOW_MS})))`;
}

/** Marks a subscription for a fresh authoritative status lookup (M1, H3). */
export function refreshRequiredStatement(db: D1Database, where: string, otid: string): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO apple_lookups (original_transaction_id, refresh_required) SELECT ?1, 1 WHERE ${where}
     ON CONFLICT (original_transaction_id) DO UPDATE SET refresh_required = 1`,
  ).bind(otid);
}

/** Notification types whose transaction may be an earlier period, not the
 *  one currently granting access (M1). */
const PAST_PERIOD_TYPES = new Set(["REFUND", "REVOKE", "REFUND_REVERSED", "REFUND_DECLINED", "CONSUMPTION_REQUEST"]);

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

/** Replay's view of one journaled lookup status (H3). */
export type LookupAcceptance = "accepted" | "rejected" | "unknown";

/** Reads the outcome detail a journaled merge recorded on its receipt. */
export function lookupAcceptance(detail: string | null, index: number): LookupAcceptance {
  if (!detail) return "unknown";
  try {
    const v = (JSON.parse(detail) as Record<string, unknown>)[`a${index}`];
    return v === 1 ? "accepted" : v === 0 ? "rejected" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Statements merging one fact set.
 *
 * Lookup statuses and replay (H3, F9, §4.4). Live, a lookup status is
 * accepted only under the in-flight version check (F6). When the merge is
 * journaled, the same batch records on the operation's receipt whether each
 * lookup status was accepted (`security_ops.detail_json`, `a<i>` = 1 or 0),
 * and the journal row copies it when finalized. Replay then:
 * - applies an accepted lookup status (ordering only: it was the newest then);
 * - never applies a rejected one;
 * - when the outcome is unknown (an uncertain row, or one finalized without
 *   detail), fails closed: applies it only if it ends access (2, 3, 5).
 * Every replayed lookup status also asks for a fresh lookup. Notification
 * statuses replay as live, under the signed-date ordering.
 */
export function mergeStatements(
  db: D1Database,
  where: string,
  facts: FactSet,
  mode: "live" | "replay" = "live",
  journaled?: { opId: string; detail: string | null },
): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (const t of facts.transactions) {
    const revSigned = t.revocationDate !== null ? t.signedDate : null;
    const reversalSigned = t.reversal ? t.signedDate : null;
    out.push(db.prepare(
      `INSERT INTO sub_transactions (transaction_id, original_transaction_id, environment, product_id,
         purchase_date, expires_date, expires_signed_at, revocation_date, revocation_signed_at,
         reversal_signed_at, is_upgraded, first_seen_signed_at, app_transaction_id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?7, ?12 WHERE ${where}
       ON CONFLICT (transaction_id) DO UPDATE SET
         app_transaction_id = COALESCE(sub_transactions.app_transaction_id, excluded.app_transaction_id),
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
      t.appTransactionId ?? null,
    ));
  }
  for (const r of facts.renewals) {
    out.push(db.prepare(
      `INSERT INTO sub_renewal (original_transaction_id, auto_renew_status, expiration_intent,
         is_in_billing_retry, grace_period_expires_date, signed_at, source, app_transaction_id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ${where}
       ON CONFLICT (original_transaction_id) DO UPDATE SET
         app_transaction_id = COALESCE(sub_renewal.app_transaction_id, excluded.app_transaction_id),
         auto_renew_status = excluded.auto_renew_status, expiration_intent = excluded.expiration_intent,
         is_in_billing_retry = excluded.is_in_billing_retry,
         grace_period_expires_date = excluded.grace_period_expires_date,
         signed_at = excluded.signed_at, source = excluded.source
       WHERE excluded.signed_at > sub_renewal.signed_at
          OR (excluded.signed_at = sub_renewal.signed_at AND excluded.source = 'notification' AND sub_renewal.source = 'api')`,
    ).bind(
      r.originalTransactionId, r.autoRenewStatus, r.expirationIntent,
      r.isInBillingRetryPeriod === null ? null : r.isInBillingRetryPeriod ? 1 : 0,
      r.gracePeriodExpiresDate, r.signedDate, r.source, r.appTransactionId ?? null,
    ));
    if (r.appTransactionId) {
      // Q2: a binding is kept even from a renewal older than the stored one.
      out.push(db.prepare(
        `UPDATE sub_renewal SET app_transaction_id = ?2
          WHERE original_transaction_id = ?1 AND app_transaction_id IS NULL AND ${where}`,
      ).bind(r.originalTransactionId, r.appTransactionId));
    }
  }
  for (const [index, s] of facts.statuses.entries()) {
    if (mode === "replay" && s.source === "lookup") {
      out.push(refreshRequiredStatement(db, where, s.originalTransactionId));
      const acceptance = lookupAcceptance(journaled?.detail ?? null, index);
      const endsAccess = [2, 3, 5].includes(s.status);
      if (acceptance === "rejected" || (acceptance === "unknown" && !endsAccess)) continue;
    }
    if (s.source === "notification" && s.notificationType && PAST_PERIOD_TYPES.has(s.notificationType)) {
      // The status is current, but the transaction may be an earlier period:
      // confirm with Apple (M1).
      out.push(refreshRequiredStatement(db, where, s.originalTransactionId));
    }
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
    const marker = crypto.randomUUID();
    const purchase = (id: string) => `(SELECT purchase_date FROM sub_transactions WHERE transaction_id = ${id})`;
    const newerTx = `(excluded.last_transaction_id = sub_status.last_transaction_id
      OR COALESCE(${purchase("excluded.last_transaction_id")}, 0) >= COALESCE(${purchase("sub_status.last_transaction_id")}, 0))`;
    out.push(db.prepare(
      `INSERT INTO sub_status (original_transaction_id, status, status_signed_at, last_transaction_id,
         confirmed_inactive_at, version, status_order_key, status_source, status_expires_date, status_grace_expires_date,
         status_mutation)
       SELECT ?1, ?2, ?3, ?4, CASE WHEN ?2 IN ${INACTIVE} THEN ${NOW_MS} END, 1, ?3, ?5, ?8, ?9, ?10
        WHERE ${where}
       ON CONFLICT (original_transaction_id) DO UPDATE SET
         status = excluded.status, status_signed_at = excluded.status_signed_at,
         -- M1: a status carrying an earlier period's transaction (a refund of
         -- a past renewal) keeps the transaction that currently grants access.
         last_transaction_id = CASE WHEN ${newerTx} THEN excluded.last_transaction_id ELSE sub_status.last_transaction_id END,
         status_expires_date = CASE WHEN ${newerTx} THEN excluded.status_expires_date ELSE sub_status.status_expires_date END,
         -- H1: billing grace is pinned with the accepted status, like the expiry.
         status_grace_expires_date = excluded.status_grace_expires_date,
         -- H3: a marker unique to this statement, so the batch can tell that
         -- this very update (not an equal earlier one) was applied.
         status_mutation = excluded.status_mutation,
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
      versionCheck ? s.expectedVersion : null, s.lastExpiresDate ?? null, s.graceExpiresDate ?? null, marker,
    ));
    if (journaled && s.source === "lookup") {
      // H3: record on this operation's receipt whether the status was
      // accepted, in the same batch as the decision.
      out.push(db.prepare(
        `UPDATE security_ops SET detail_json = json_set(COALESCE(detail_json, '{}'), '$.a${index}',
           CASE WHEN EXISTS (SELECT 1 FROM sub_status WHERE original_transaction_id = ?2 AND status_mutation = ?3)
                THEN 1 ELSE 0 END)
          WHERE op_id = ?1 AND ${where}`,
      ).bind(journaled.opId, s.originalTransactionId, marker));
    }
    if (mode === "live" && s.source === "notification") {
      // A notification we hadn't seen, whose status lost to a lookup's order
      // key but disagrees with it: one of the two is out of date, so ask Apple
      // again. The version bump makes a lookup already in flight fail its F6
      // check, so it can't clear the request. Past-period types always ask for
      // a refresh (above) and need the same protection when they don't apply.
      // Runs once per notification: the caller gates every statement on having
      // just recorded its UUID, so a redelivery or history copy does nothing.
      const past = s.notificationType !== undefined && PAST_PERIOD_TYPES.has(s.notificationType) ? 1 : 0;
      const lost = `EXISTS (SELECT 1 FROM sub_status WHERE original_transaction_id = ?1 AND status_mutation IS NOT ?2
        AND (?3 = 1 OR (status_source = 'lookup'
          AND (status <> ?4 OR last_transaction_id <> ?5 OR status_expires_date IS NOT ?6
            OR (?4 = 4 AND status_grace_expires_date IS NOT ?7)))))`;
      const params = [s.originalTransactionId, marker, past, s.status, s.lastTransactionId, s.lastExpiresDate ?? null, s.graceExpiresDate ?? null];
      out.push(db.prepare(
        `INSERT INTO apple_lookups (original_transaction_id, refresh_required) SELECT ?1, 1 WHERE ${lost} AND ${where}
         ON CONFLICT (original_transaction_id) DO UPDATE SET refresh_required = 1`,
      ).bind(...params));
      out.push(db.prepare(
        `UPDATE sub_status SET version = version + 1 WHERE original_transaction_id = ?1 AND ${lost} AND ${where}`,
      ).bind(...params));
    }
    if (affirmative) {
      // Both effects need this very update to have been applied (H3's marker):
      // an equal status that changed nothing must not clear a grace deadline
      // pinned since, or reinstate anything.
      const applied = `EXISTS (SELECT 1 FROM sub_status WHERE original_transaction_id = ?1
        AND status_mutation = ?2 AND last_transaction_id = ?3 AND status IN (1, 4))`;
      if (s.source === "lookup" && s.transactionSignedAt !== undefined) {
        // An authoritative affirmative status reinstates a revoked transaction
        // (spec rule 3) only if Apple signed that transaction, without a
        // revocation, after signing the revocation. Ties favor the revocation.
        out.push(db.prepare(
          `UPDATE sub_transactions SET reversal_signed_at = ${nmax("reversal_signed_at", "?4")}
            WHERE transaction_id = ?3 AND revocation_signed_at IS NOT NULL AND revocation_signed_at < ?4
              AND ${applied} AND ${where}`,
        ).bind(s.originalTransactionId, marker, s.lastTransactionId, s.transactionSignedAt));
      }
      // Clears the pinned grace deadline (§5.6).
      out.push(db.prepare(
        `UPDATE entitlement_counters SET uncertain_since = NULL
          WHERE entitlement_kind = 'subscription' AND entitlement_id = ?1 AND ${applied} AND ${where}`,
      ).bind(s.originalTransactionId, marker, s.lastTransactionId));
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
