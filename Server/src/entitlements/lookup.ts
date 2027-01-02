// Coalesced, leased status lookups (Phase 2 §5.2): one in-flight Apple call
// per subscription, a 10-minute fresh window, hourly budgets, 429 backoff, and
// the in-flight version check (F6).

import { incrementMany } from "../counters";
import { guardedBatch, type Guard, type WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import type { Env } from "../env";
import type { Services } from "../services";
import { AppleRateLimited } from "./apple-api";
import { emptyFacts, type FactSet } from "./facts";
import { mergeFactsBatch, type MergeOutcome } from "./merge";
import { PLUS_PRODUCTS, EvidenceInvalid, VerificationUnavailable } from "./storekit";
import { reserveVerificationUnits } from "../identity/verifications";
import { bumpProjection } from "../security/sql";

const FRESH_MS = 10 * 60 * 1000;
const LEASE_MS = 30 * 1000;
const WAIT_MS = 2000;

export type LookupResult =
  | { kind: "fetched"; facts: FactSet; leaseOwner: string }
  | { kind: "fresh" }
  | { kind: "unavailable"; reason: string };

export interface LookupDeps {
  env: Env;
  services: Services;
  ctx: WriteContext;
  verificationsHourly: number;
  statusHourly: number;
}

async function readState(db: D1Database, otid: string) {
  return db.prepare(
    `SELECT a.fetched_at, a.lease_owner, a.lease_until, a.refresh_required,
            (SELECT version FROM sub_status WHERE original_transaction_id = ?1) AS version,
            (SELECT value_json FROM checkpoints WHERE name = 'apple_backoff') AS backoff,
            ${NOW_MS} AS now
       FROM (SELECT 1) LEFT JOIN apple_lookups a ON a.original_transaction_id = ?1`,
  ).bind(otid).first<{
    fetched_at: number | null; lease_owner: string | null; lease_until: number | null;
    refresh_required: number | null; version: number | null; backoff: string | null; now: number;
  }>();
}

/** Fetches the current status from Apple unless a fresh result is stored or
 *  another request holds the lease. Verifies every embedded JWS. */
export async function lookupStatus(deps: LookupDeps, otid: string, options: { force?: boolean } = {}): Promise<LookupResult> {
  const { env, services, ctx } = deps;
  const db = env.DB;
  if (!services.apple.configured) return { kind: "unavailable", reason: "not_configured" };
  const state = await readState(db, otid);
  if (!state) return { kind: "unavailable", reason: "read" };
  const fresh = (s: typeof state) => s.fetched_at !== null && s.fetched_at > s.now - FRESH_MS && s.refresh_required === 0;
  if (!options.force && fresh(state)) return { kind: "fresh" };
  const backoffUntil = state.backoff ? Number((JSON.parse(state.backoff) as { until?: number }).until ?? 0) : 0;
  if (backoffUntil > state.now) return { kind: "unavailable", reason: "backoff" };

  const owner = crypto.randomUUID();
  const lease = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO apple_lookups (original_transaction_id, lease_owner, lease_until)
       SELECT ?1, ?2, ${NOW_MS} + ?3 WHERE ${g.where}
       ON CONFLICT (original_transaction_id) DO UPDATE SET lease_owner = excluded.lease_owner, lease_until = excluded.lease_until
        WHERE apple_lookups.lease_until IS NULL OR apple_lookups.lease_until < ${NOW_MS}`,
    ).bind(otid, owner, LEASE_MS),
  ]);
  if (!lease.ok) return { kind: "unavailable", reason: lease.reason };
  if ((lease.results[0]?.meta.changes ?? 0) === 0) {
    // Someone else is asking Apple: wait briefly, then use stored facts.
    const until = Date.now() + WAIT_MS;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      const again = await readState(db, otid);
      if (again && fresh(again)) return { kind: "fresh" };
    }
    return { kind: "unavailable", reason: "leased" };
  }
  const release = async (code: string) => {
    await guardedBatch(db, ctx, (g) => [db.prepare(
      `UPDATE apple_lookups SET lease_owner = NULL, lease_until = NULL, last_error_code = ?2
        WHERE original_transaction_id = ?1 AND lease_owner = ?3 AND ${g.where}`,
    ).bind(otid, code, owner)]);
  };
  const budget = await incrementMany(db, ctx, [{ name: "apple_status", windowMs: 3_600_000, limit: deps.statusHourly }]);
  if (!budget.admitted) {
    await release("budget");
    return { kind: "unavailable", reason: "budget" };
  }
  let items;
  try {
    items = (await services.apple.getAllSubscriptionStatuses(otid)).filter((i) => i.originalTransactionId === otid);
  } catch (error) {
    if (error instanceof AppleRateLimited) {
      await guardedBatch(db, ctx, (g) => [db.prepare(
        `INSERT INTO checkpoints (name, value_json, updated_at) SELECT 'apple_backoff', ?, ${NOW_MS} WHERE ${g.where}
         ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).bind(JSON.stringify({ until: error.retryAtMs }))]);
      await release("rate_limited");
      return { kind: "unavailable", reason: "rate_limited" };
    }
    await release("unavailable");
    return { kind: "unavailable", reason: "apple" };
  }
  const reserved = await reserveVerificationUnits(db, ctx, deps.verificationsHourly, items.length * 2);
  if (!reserved.ok) {
    await release("verification_budget");
    return { kind: "unavailable", reason: "verification_budget" };
  }
  const facts = emptyFacts();
  try {
    for (const item of items) {
      const tx = await services.storekit.transaction(item.signedTransactionInfo);
      const renewal = await services.storekit.renewal(item.signedRenewalInfo);
      if (!PLUS_PRODUCTS.has(tx.productId)) continue;
      facts.transactions.push({ ...tx, reversal: false });
      facts.renewals.push({ ...renewal, source: "api" });
      const now = state.now;
      const affirmative = (item.status === 1 || item.status === 4) && tx.revocationDate === null && !tx.isUpgraded &&
        ((tx.expiresDate ?? 0) > now || (item.status === 4 && (renewal.gracePeriodExpiresDate ?? 0) > now));
      facts.statuses.push({
        originalTransactionId: otid, status: item.status, lastTransactionId: tx.transactionId,
        // R5: ordered by the lookup's start time on the database clock, not
        // Apple's signedDate. Sandbox (P2-69, Dec 30) showed signedDate
        // tracking the response time, but that isn't documented, so the
        // defensive rule applies before production. Applied only under the
        // version check (F6), so it loses to any notification merged after
        // the lookup started; a notification signed later still wins. The key
        // orders statuses only: undoing a refund goes by Apple's signedDate.
        orderKey: state.now, transactionSignedAt: tx.signedDate, source: "lookup", expectedVersion: state.version ?? 0, affirmative,
        lastExpiresDate: tx.expiresDate, graceExpiresDate: renewal.gracePeriodExpiresDate,
      });
    }
  } catch (error) {
    await release(error instanceof EvidenceInvalid ? "invalid" : error instanceof VerificationUnavailable ? "verify_unavailable" : "error");
    return { kind: "unavailable", reason: "verification" };
  }
  return { kind: "fetched", facts, leaseOwner: owner };
}

/** Marks a successful lookup; runs before the merge statements so the F6
 *  version check can set refresh_required again. */
export function lookupDoneStatement(db: D1Database, g: Guard, otid: string, owner: string) {
  return [
    // Clearing refresh_required can change the plan, so a push decided before
    // must be decided again (#27 §3.2).
    bumpProjection(db, g.where, `SELECT l.installation_id FROM entitlement_links l JOIN apple_lookups a
        ON a.original_transaction_id = l.entitlement_id AND a.refresh_required = 1 AND a.lease_owner = ?2
      WHERE l.entitlement_kind = 'subscription' AND l.entitlement_id = ?1`, otid, owner),
    db.prepare(
    `UPDATE apple_lookups SET fetched_at = ${NOW_MS}, last_success_at = ${NOW_MS}, refresh_required = 0,
            lease_owner = NULL, lease_until = NULL, last_error_code = NULL
      WHERE original_transaction_id = ?1 AND lease_owner = ?2 AND ${g.where}`,
    ).bind(otid, owner),
  ];
}

/** Lookup and merge one subscription outside a request (status job, history
 *  fallback). */
export async function refreshSubscription(
  deps: LookupDeps & { journal: D1Database; journalFence: string },
  otid: string,
): Promise<LookupResult["kind"] | MergeOutcome["ok"]> {
  const result = await lookupStatus(deps, otid, { force: true });
  if (result.kind !== "fetched") return result.kind;
  const merged = await mergeFactsBatch(
    { db: deps.env.DB, journal: deps.journal, backend: deps.env.BACKEND }, deps.ctx, deps.journalFence, result.facts,
    { before: (g) => lookupDoneStatement(deps.env.DB, g, otid, result.leaseOwner) },
  );
  return merged.ok;
}
