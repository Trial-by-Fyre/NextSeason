// Effective plan (spec §4.2–4.3, Phase 2 §5.4, §5.6, §4.4). A pure function,
// unit-tested against every spec row; the reader below gathers its inputs.
// Derived, never authoritative when stored.

import { linkAccountOkSql } from "./links";

export const GRACE_MS = 72 * 60 * 60 * 1000;

export type PlanReason =
  | "complimentary" | "verified" | "verifying" | "displaced" | "uncertain" | "lapsed" | "none";

export interface SubscriptionFacts {
  originalTransactionId: string;
  status: number | null;
  confirmedInactiveAt: number | null;
  lastTx: {
    expiresDate: number | null;
    revoked: boolean;
    isUpgraded: boolean;
  } | null;
  /** sub_status.status_expires_date: the last transaction's expiry as
   *  confirmed by the accepted Apple status (H1). A transaction fact alone
   *  (client JWS, history) never moves it. */
  statusExpiresDate: number | null;
  /** sub_status.status_grace_expires_date: Apple's billing grace end as
   *  signed with the accepted status (H1); used only while status is 4. */
  graceEnd: number | null;
  uncertainSince: number | null;
  refreshRequired: boolean;
}

export interface LinkInput {
  kind: "subscription" | "complimentary";
  entitlementId: string;
  state: "effective" | "displaced";
}

export interface PlanInputs {
  links: LinkInput[];
  subscriptions: Map<string, SubscriptionFacts>;
  /** Approved, unrevoked complimentary claim IDs. */
  approvedClaims: Set<string>;
  now: number;
  /** `restore_refresh_until` (§4.4); 0 when no restore window is open. */
  restoreRefreshUntil: number;
}

export interface PlanResult {
  plan: "plus" | "free";
  reason: PlanReason;
  validUntil: number | null;
  grantedBy: { kind: string; entitlementId: string } | null;
}

type SubState =
  | { state: "verified"; until: number }
  | { state: "verifying"; until: number }
  | { state: "uncertain" }
  | { state: "lapsed" }
  | { state: "unknown" };

/** One subscription's state under §4.2 (verified), §5.6 (derived 72-hour
 *  grace) and §4.4 (no-downgrade window, narrowed by F9). */
export function subscriptionState(s: SubscriptionFacts, now: number, restoreRefreshUntil: number): SubState {
  if (s.status === null || s.lastTx === null) return { state: "unknown" };
  const known = s.confirmedInactiveAt !== null || s.lastTx.revoked;
  const activeStatus = s.status === 1 || s.status === 4;
  const txOk = !s.lastTx.revoked && !s.lastTx.isUpgraded;
  if (activeStatus && txOk && s.confirmedInactiveAt === null) {
    // H1: only the status-confirmed expiry counts. A later expiry on the
    // transaction row (or any other transaction) without an accepted status
    // neither restores `verified` nor moves the grace base.
    const verifiedUntil = statusConfirmedExpiry(s);
    if (verifiedUntil > now) return { state: "verified", until: verifiedUntil };
    // Derived operational grace: effective expiry passed, no newer verified
    // fact. The deadline is pinned by uncertain_since once written.
    const deadline = (s.uncertainSince ?? verifiedUntil) + GRACE_MS;
    if (now < deadline) return { state: "verifying", until: deadline };
    if (now < restoreRefreshUntil && s.refreshRequired) return { state: "verifying", until: restoreRefreshUntil };
    return { state: "uncertain" };
  }
  // No-downgrade window after a restore: only for genuinely unknown cases,
  // never for confirmed-inactive or revoked subscriptions (F9).
  if (!known && now < restoreRefreshUntil && s.refreshRequired) {
    return { state: "verifying", until: restoreRefreshUntil };
  }
  return { state: "lapsed" };
}

/** The effective expiry an accepted status confirms: the status's own
 *  transaction expiry, or Apple's billing grace while status 4 (H1). */
export function statusConfirmedExpiry(s: SubscriptionFacts): number {
  return Math.max(s.statusExpiresDate ?? 0, s.status === 4 ? s.graceEnd ?? 0 : 0);
}

export function effectivePlan(input: PlanInputs): PlanResult {
  const { links, now } = input;
  const effective = links.filter((l) => l.state === "effective");
  const displaced = links.filter((l) => l.state === "displaced");

  for (const l of effective) {
    if (l.kind === "complimentary" && input.approvedClaims.has(l.entitlementId)) {
      return { plan: "plus", reason: "complimentary", validUntil: null, grantedBy: { kind: l.kind, entitlementId: l.entitlementId } };
    }
  }
  let best: PlanResult | null = null;
  let sawUncertain = false;
  for (const l of effective) {
    if (l.kind !== "subscription") continue;
    const facts = input.subscriptions.get(l.entitlementId);
    if (!facts) continue;
    const st = subscriptionState(facts, now, input.restoreRefreshUntil);
    if (st.state === "verified") {
      if (!best || best.reason !== "verified" || (best.validUntil ?? 0) < st.until) {
        best = { plan: "plus", reason: "verified", validUntil: st.until, grantedBy: { kind: l.kind, entitlementId: l.entitlementId } };
      }
    } else if (st.state === "verifying" && (!best || (best.reason === "verifying" && (best.validUntil ?? 0) < st.until))) {
      best = { plan: "plus", reason: "verifying", validUntil: st.until, grantedBy: { kind: l.kind, entitlementId: l.entitlementId } };
    } else if (st.state === "uncertain") {
      sawUncertain = true;
    }
  }
  if (best) return best;

  const grants = (l: LinkInput) => {
    if (l.kind === "complimentary") return input.approvedClaims.has(l.entitlementId);
    const facts = input.subscriptions.get(l.entitlementId);
    if (!facts) return false;
    const st = subscriptionState(facts, now, input.restoreRefreshUntil).state;
    return st === "verified" || st === "verifying";
  };
  if (displaced.some(grants)) return { plan: "free", reason: "displaced", validUntil: null, grantedBy: null };
  if (sawUncertain) return { plan: "free", reason: "uncertain", validUntil: null, grantedBy: null };
  if (links.length > 0) return { plan: "free", reason: "lapsed", validUntil: null, grantedBy: null };
  return { plan: "free", reason: "none", validUntil: null, grantedBy: null };
}

// ------------------------------------------------------------------ reader

interface SubRow {
  original_transaction_id: string;
  status: number | null;
  confirmed_inactive_at: number | null;
  expires_date: number | null;
  revoked: number | null;
  is_upgraded: number | null;
  status_expires_date: number | null;
  grace_end: number | null;
  uncertain_since: number | null;
  refresh_required: number | null;
}

export async function readSubscriptionFacts(db: D1Database, otids: string[]): Promise<Map<string, SubscriptionFacts>> {
  if (otids.length === 0) return new Map();
  const { results } = await db.prepare(subscriptionFactsSql(`SELECT value FROM json_each(?)`))
    .bind(JSON.stringify(otids)).all<Record<string, unknown>>();
  return subscriptionFacts(results);
}

/** The facts of the subscriptions whose IDs `ids` selects, as its column `value`. */
export const subscriptionFactsSql = (ids: string) =>
    `SELECT o.value AS original_transaction_id, s.status, s.confirmed_inactive_at,
            t.expires_date,
            CASE WHEN t.transaction_id IS NULL THEN NULL
                 ELSE (t.revocation_signed_at IS NOT NULL AND COALESCE(t.reversal_signed_at, 0) <= t.revocation_signed_at) END AS revoked,
            t.is_upgraded, s.status_expires_date,
            s.status_grace_expires_date AS grace_end,
            c.uncertain_since, a.refresh_required
       FROM (${ids}) o
       LEFT JOIN sub_status s ON s.original_transaction_id = o.value
       LEFT JOIN sub_transactions t ON t.transaction_id = s.last_transaction_id
       LEFT JOIN entitlement_counters c ON c.entitlement_kind = 'subscription' AND c.entitlement_id = o.value
       LEFT JOIN apple_lookups a ON a.original_transaction_id = o.value`;

export function subscriptionFacts(rows: Record<string, unknown>[]): Map<string, SubscriptionFacts> {
  const map = new Map<string, SubscriptionFacts>();
  for (const r of rows as unknown as SubRow[]) {
    map.set(r.original_transaction_id, {
      originalTransactionId: r.original_transaction_id,
      status: r.status,
      confirmedInactiveAt: r.confirmed_inactive_at,
      lastTx: r.revoked === null ? null : {
        expiresDate: r.expires_date, revoked: r.revoked === 1, isUpgraded: r.is_upgraded === 1,
      },
      statusExpiresDate: r.status_expires_date,
      graceEnd: r.grace_end,
      uncertainSince: r.uncertain_since,
      refreshRequired: r.refresh_required === 1,
    });
  }
  return map;
}

export interface InstallationPlanContext {
  inputs: PlanInputs;
  result: PlanResult;
}

/** Reads everything effectivePlan needs for one installation, and computes it. */
export async function computePlan(
  db: D1Database,
  installationId: string,
  now: number,
  restoreRefreshUntil: number,
): Promise<InstallationPlanContext> {
  // Q2: a link whose subscription Apple has since bound to another account
  // no longer grants anything (it also holds no slot, see links.ts).
  const { results: links } = await db.prepare(
    `SELECT l.entitlement_kind AS kind, l.entitlement_id AS entitlementId, l.state
       FROM entitlement_links l JOIN installations i ON i.id = l.installation_id
      WHERE l.installation_id = ? AND ${linkAccountOkSql("l", "i")}`,
  ).bind(installationId).all<LinkInput>();
  const subIds = links.filter((l) => l.kind === "subscription").map((l) => l.entitlementId);
  const claimIds = links.filter((l) => l.kind === "complimentary").map((l) => l.entitlementId);
  const subscriptions = await readSubscriptionFacts(db, subIds);
  const approvedClaims = new Set<string>();
  if (claimIds.length > 0) {
    const { results } = await db.prepare(
      `SELECT id FROM complimentary_claims WHERE id IN (SELECT value FROM json_each(?))
         AND status = 'approved' AND revoked_at IS NULL`,
    ).bind(JSON.stringify(claimIds)).all<{ id: string }>();
    for (const r of results) approvedClaims.add(r.id);
  }
  const inputs: PlanInputs = { links, subscriptions, approvedClaims, now, restoreRefreshUntil };
  return { inputs, result: effectivePlan(inputs) };
}
