// Status job (Phase 2 §5.8, R4): every 5 minutes, ≤ 50 lookups, choosing
// subscriptions with effective OR pending links in priority order.

import type { Flags } from "../config";
import type { WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import type { Env } from "../env";
import { readJournalFlagsUncached } from "../journal";
import type { Services } from "../services";
import { refreshSubscription } from "./lookup";

const H = 3_600_000;

/** Candidates in the order of §5.8. Exposed for tests. */
export async function statusCandidates(db: D1Database, limit: number): Promise<string[]> {
  const { results } = await db.prepare(
    `WITH subs AS (
       SELECT entitlement_id AS otid FROM entitlement_links WHERE entitlement_kind = 'subscription'
       UNION SELECT entitlement_id FROM pending_links WHERE entitlement_kind = 'subscription'),
     scored AS (
       SELECT subs.otid,
              CASE
                WHEN COALESCE(a.last_success_at, 0) = 0
                     AND NOT EXISTS (SELECT 1 FROM entitlement_links l WHERE l.entitlement_kind = 'subscription' AND l.entitlement_id = subs.otid)
                  THEN 0
                WHEN a.refresh_required = 1 THEN 1
                WHEN e.expiry <= ${NOW_MS} AND e.expiry > ${NOW_MS} - ${72 * H} AND COALESCE(a.fetched_at, 0) < ${NOW_MS} - ${15 * 60_000} THEN 2
                WHEN e.expiry > ${NOW_MS} AND e.expiry <= ${NOW_MS} + ${24 * H} AND COALESCE(a.fetched_at, 0) < ${NOW_MS} - ${H} THEN 3
                WHEN COALESCE(a.fetched_at, 0) < ${NOW_MS} - ${7 * 24 * H} THEN 4
              END AS priority,
              COALESCE(a.fetched_at, 0) AS fetched
         FROM subs
         LEFT JOIN apple_lookups a ON a.original_transaction_id = subs.otid
         LEFT JOIN (SELECT original_transaction_id AS otid, MAX(expires_date) AS expiry FROM sub_transactions
                     GROUP BY original_transaction_id) e ON e.otid = subs.otid
         WHERE COALESCE(a.lease_until, 0) < ${NOW_MS})
     SELECT otid FROM scored WHERE priority IS NOT NULL ORDER BY priority, fetched LIMIT ?`,
  ).bind(limit).all<{ otid: string }>();
  return results.map((r) => r.otid);
}

export async function runStatusJob(env: Env, services: Services, ctx: WriteContext, flags: Flags, limit = 50): Promise<number> {
  if (!services.apple.configured) return 0;
  const journalFence = (await readJournalFlagsUncached(env.JOURNAL)).journalFence;
  const statusHourly = env.BACKEND === "prod" ? flags.appleStatusHourly : Math.max(1, Math.floor(flags.appleStatusHourly / 10));
  let done = 0;
  for (const otid of await statusCandidates(env.DB, limit)) {
    const r = await refreshSubscription({
      env, services, ctx, journal: env.JOURNAL, journalFence,
      verificationsHourly: flags.verificationsHourly, statusHourly,
    }, otid);
    if (r === true) done++;
    if (r === "unavailable") break; // budget, backoff or Apple down: try next run
  }
  return done;
}
