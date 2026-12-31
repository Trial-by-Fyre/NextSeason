// App Store Server Notifications V2 (spec §4.6, Phase 2 §5.7) and bounded,
// resumable notification-history recovery (F13).

import { incrementMany } from "../counters";
import { mustCommit, type WriteContext } from "../db/guarded";
import { NOW_MS, sqlId } from "../db/sql";
import type { Env } from "../env";
import { parseJson } from "../http/body";
import type { RequestContext } from "../http/context";
import { readJournalFlagsUncached } from "../journal";
import { log } from "../log";
import { raiseAlert } from "../ops";
import type { Services } from "../services";
import { reserveVerificationUnits } from "../identity/verifications";
import { readCheckpoint } from "../work";
import { ApplePaginationRejected } from "./apple-api";
import { emptyFacts, type FactSet } from "./facts";
import { mergeFactsBatch } from "./merge";
import { EvidenceInvalid, PLUS_PRODUCTS, VerificationUnavailable, type VerifiedNotification } from "./storekit";

export type IngestResult = "applied" | "duplicate" | "recorded" | "invalid" | "retry";

/** Verifies the nested JWS and turns a notification into facts. */
async function notificationFacts(services: Services, n: VerifiedNotification, now: number): Promise<FactSet | null> {
  if (!n.signedTransactionInfo) return null;
  const tx = await services.storekit.transaction(n.signedTransactionInfo);
  if (!PLUS_PRODUCTS.has(tx.productId)) return null;
  const renewal = n.signedRenewalInfo ? await services.storekit.renewal(n.signedRenewalInfo) : null;
  const facts = emptyFacts();
  facts.transactions.push({ ...tx, reversal: n.notificationType === "REFUND_REVERSED" });
  if (renewal) facts.renewals.push({ ...renewal, source: "notification" });
  if (n.status !== null) {
    const affirmative = (n.status === 1 || n.status === 4) && tx.revocationDate === null && !tx.isUpgraded &&
      ((tx.expiresDate ?? 0) > now || (n.status === 4 && (renewal?.gracePeriodExpiresDate ?? 0) > now));
    facts.statuses.push({
      originalTransactionId: tx.originalTransactionId, status: n.status, lastTransactionId: tx.transactionId,
      orderKey: n.signedDate, source: "notification", affirmative,
      lastExpiresDate: tx.expiresDate, notificationType: n.notificationType,
      graceExpiresDate: renewal?.gracePeriodExpiresDate ?? null,
    });
  }
  return facts;
}

/**
 * Applies one verified notification exactly once: the UUID insert and every
 * fact statement commit in one batch, gated on the insert having happened in
 * this batch, so a duplicate (or its history copy) changes nothing (P2-15).
 */
export async function ingestNotification(
  deps: { env: Env; services: Services; ctx: WriteContext; journalFence: string },
  n: VerifiedNotification,
): Promise<IngestResult> {
  const db = deps.env.DB;
  const seen = await db.prepare(`SELECT 1 AS x FROM appstore_notifications WHERE notification_uuid = ?`)
    .bind(n.notificationUUID).first();
  if (seen) return "duplicate";
  let facts: FactSet | null;
  try {
    facts = await notificationFacts(deps.services, n, deps.ctx.start);
  } catch (error) {
    if (error instanceof VerificationUnavailable) return "retry";
    return "invalid";
  }
  const insertUuid = (gid: string, where: string) => db.prepare(
    `INSERT INTO appstore_notifications (notification_uuid, type, received_at, received_guard)
     SELECT ?1, ?2, ${NOW_MS}, ?3 WHERE ${where} ON CONFLICT (notification_uuid) DO NOTHING`,
  ).bind(n.notificationUUID, n.notificationType.slice(0, 64), gid);
  const merged = await mergeFactsBatch(
    { db, journal: deps.env.JOURNAL, backend: deps.env.BACKEND }, deps.ctx, deps.journalFence, facts ?? emptyFacts(),
    {
      before: (g) => [insertUuid(g.id, g.where)],
      gate: (g) => `EXISTS (SELECT 1 FROM appstore_notifications WHERE notification_uuid = ${quote(n.notificationUUID)}
                     AND received_guard = ${sqlId(g.id)})`,
    },
  );
  if (!merged.ok) return "retry";
  // The UUID insert is the batch's first statement. If it changed nothing,
  // another request recorded this notification since the check above, and the
  // gate kept every fact statement from applying.
  if ((merged.results[0]?.meta.changes ?? 0) === 0) return "duplicate";
  return facts ? "applied" : "recorded";
}

/** Notification UUIDs are Apple UUIDs; anything else is quoted safely. */
function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export async function handleNotification(rc: RequestContext): Promise<Response> {
  const body = parseJson(rc);
  const payload = body.signedPayload;
  if (typeof payload !== "string" || payload.length === 0) return countFailure(rc);
  // A notification carries at most three JWS (F12).
  const budget = await reserveVerificationUnits(rc.env.DB, rc.ctx, rc.flags.verificationsHourly, 3);
  if (!budget.ok) return new Response(null, { status: 500 });
  let n: VerifiedNotification;
  try {
    n = await rc.services.storekit.notification(payload);
  } catch (error) {
    if (error instanceof EvidenceInvalid) return countFailure(rc);
    return new Response(null, { status: 500 }); // OCSP/network: Apple retries
  }
  const result = await ingestNotification({ env: rc.env, services: rc.services, ctx: rc.ctx, journalFence: rc.journalFence }, n);
  if (result === "retry") return new Response(null, { status: 500 });
  if (result === "invalid") return countFailure(rc);
  log("notification", { outcome: result, kind: n.notificationType });
  return new Response(null, { status: 200 });
}

async function countFailure(rc: RequestContext): Promise<Response> {
  const counted = await incrementMany(rc.env.DB, rc.ctx, [{ name: "notification_failures", windowMs: 3_600_000, limit: 10 }]);
  if (!counted.admitted) await raiseAlert(rc.env.DB, rc.ctx, "notification_signature_failures", "warning");
  return new Response(null, { status: 400 });
}

// ------------------------------------------------------- history recovery

const HISTORY_OVERLAP_MS = 6 * 3_600_000;
const DAY = 24 * 3_600_000;
interface RecoveryWindow { startDate: number; endDate: number; token: string | null; pages: number }

export async function runHistoryRecovery(
  env: Env,
  services: Services,
  ctx: WriteContext,
  limits: { pages?: number; ms?: number; historyHourly: number; verificationsHourly: number } ,
): Promise<"idle" | "progress" | "complete" | "unavailable" | "fallback"> {
  if (!services.apple.configured) return "unavailable";
  const db = env.DB;
  const journalFence = (await readJournalFlagsUncached(env.JOURNAL)).journalFence;
  const main = await readCheckpoint<{ at: number }>(db, "history_main");
  let window = await readCheckpoint<RecoveryWindow>(db, "history_recovery");
  const now = ctx.start;
  // Per-run counts for operators (Dec 30 validation): Sandbox history lagged
  // delivery by a few minutes, and without counts a run that found nothing
  // looked the same as one that dropped items. `applied` means newly recorded
  // with its facts merged, even if its status lost to a newer one. `fetched`
  // counts whole pages, so it exceeds the other counts when a run stops partway
  // through a page; the next run fetches that page again.
  const counts = { pages: 0, fetched: 0, applied: 0, recorded: 0, duplicate: 0, invalid: 0 };
  const report = <T extends string>(outcome: T): T => {
    log("history_recovery", { outcome, ...counts, ...(window ? { windowStart: window.startDate, windowEnd: window.endDate } : {}) });
    return outcome;
  };
  const save = (name: string, value: unknown) => mustCommit(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?1, ?2, ${NOW_MS} WHERE ${g.where}
       ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).bind(name, JSON.stringify(value)),
  ]);
  if (!window) {
    if (!main) {
      await save("history_main", { at: now });
      return report("idle");
    }
    const retention = (env.BACKEND === "prod" ? 180 : 30) * DAY;
    const startDate = main.at - HISTORY_OVERLAP_MS;
    if (startDate < now - retention) {
      // Beyond history retention: refresh every linked subscription instead.
      await mustCommit(db, ctx, (g) => [
        db.prepare(
          `INSERT INTO apple_lookups (original_transaction_id, refresh_required)
           SELECT otid, 1 FROM (
             SELECT entitlement_id AS otid FROM entitlement_links WHERE entitlement_kind = 'subscription'
             UNION SELECT entitlement_id FROM pending_links WHERE entitlement_kind = 'subscription') WHERE ${g.where}
           ON CONFLICT (original_transaction_id) DO UPDATE SET refresh_required = 1, fetched_at = 0`,
        ),
      ]);
      await save("history_main", { at: now });
      return report("fallback");
    }
    window = { startDate, endDate: now, token: null, pages: 0 };
    await save("history_recovery", window);
  }
  const deadline = Date.now() + (limits.ms ?? 120_000);
  for (let page = 0; page < (limits.pages ?? 10) && Date.now() < deadline; page++) {
    const budget = await incrementMany(db, ctx, [{ name: "apple_history", windowMs: 3_600_000, limit: limits.historyHourly }]);
    if (!budget.admitted) return report("unavailable");
    // Checked per page: up to 20 notifications × 3 JWS (F12).
    const reserved = await reserveVerificationUnits(db, ctx, limits.verificationsHourly, 60);
    if (!reserved.ok) return report("unavailable");
    let result;
    try {
      result = await services.apple.getNotificationHistory({ startDate: window.startDate, endDate: window.endDate }, window.token);
    } catch (error) {
      if (error instanceof ApplePaginationRejected) {
        window = { ...window, token: null, pages: 0 }; // restart the same window: applying is idempotent
        await save("history_recovery", window);
        continue;
      }
      return report("unavailable");
    }
    counts.pages++;
    counts.fetched += result.signedPayloads.length;
    for (const signed of result.signedPayloads) {
      let n: VerifiedNotification;
      try {
        n = await services.storekit.notification(signed);
      } catch (error) {
        if (error instanceof VerificationUnavailable) return report("unavailable");
        counts.invalid++;
        continue; // invalid item: skip, counted in the run's log line
      }
      const r = await ingestNotification({ env, services, ctx, journalFence }, n);
      if (r === "retry") return report("unavailable");
      counts[r === "invalid" ? "invalid" : r]++;
    }
    if (!result.hasMore) {
      await save("history_main", { at: window.endDate });
      await mustCommit(db, ctx, (g) => [db.prepare(`DELETE FROM checkpoints WHERE name = 'history_recovery' AND ${g.where}`)]);
      return report("complete");
    }
    window = { ...window, token: result.paginationToken, pages: window.pages + 1 };
    await save("history_recovery", window);
  }
  return report("progress");
}
