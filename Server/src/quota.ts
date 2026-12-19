// Provider quota reservations (design §7.1). A reservation is admitted only if
// it fits under the planning limit (and, for provisional work, also under the
// provisional reserve). D1 executes one batch at a time per database, so
// concurrent reservations can't exceed a limit.

import { getFlags, type Flags } from "./config";
import { checkpointQuota, readJournalFlagsUncached } from "./journal";
import { guardedBatch, type WriteContext } from "./db/guarded";
import { raiseAlert } from "./ops";
import { NOW_MS, newId } from "./db/sql";

export const RESERVATION_TTL_MS = 10 * 60 * 1000;
/** No provider call starts this close to the end of a billing period, so a
 *  call (and clock skew with the provider) can't land in the next period
 *  (ChatGPT follow-up 2). Longer than the reservation TTL. */
export const BOUNDARY_BLACKOUT_MS = 60 * 60 * 1000;

export interface QuotaPolicy {
  provider: string;
  hardLimit: number;
  planningLimit: number;
  provisionalLimit: number;
  /** Largest single reservation (F8), so a bug can't reserve the month at once. */
  maxUnitsPerReservation: number;
  /** Kill switch that must be on for any reservation (L6). */
  enabledFlag?: "motnEnabled" | "tvmazeEnabled";
}

/** MotN Free plan [P #18]: planning 800 of 1,000, provisional ≤ 80. Limits
 *  change only through an owner script; nothing here can raise them. */
export const MOTN_POLICY: QuotaPolicy = {
  provider: "motn",
  hardLimit: 1000,
  planningLimit: 800,
  provisionalLimit: 80,
  maxUnitsPerReservation: 5,
  enabledFlag: "motnEnabled",
};

export interface Period {
  key: string;
  startsAt: number;
  endsAt: number;
}

/** Monthly period keyed to an anchor day (UTC, 1–28 so every month has it).
 *  The MotN billing anchor is account-specific [U]; the owner confirms it
 *  before #26. */
export function monthlyPeriod(nowMs: number, anchorDay: number): Period {
  if (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 28) {
    throw new Error("anchor day must be 1–28");
  }
  const d = new Date(nowMs);
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth();
  if (d.getUTCDate() < anchorDay) {
    month -= 1;
    if (month < 0) {
      month = 11;
      year -= 1;
    }
  }
  return {
    key: `${year}-${String(month + 1).padStart(2, "0")}@${anchorDay}`,
    startsAt: Date.UTC(year, month, anchorDay),
    endsAt: Date.UTC(year, month + 1, anchorDay),
  };
}

export function monthlyPeriodKey(nowMs: number, anchorDay: number): string {
  return monthlyPeriod(nowMs, anchorDay).key;
}

export type ReserveResult =
  | { ok: true; reservationId: string; periodKey: string }
  | {
      ok: false;
      reason:
        | "quota_exhausted" | "provisional_exhausted" | "provider_disabled"
        | "fenced" | "expired" | "installation_changed" | "journal_refused";
    };

export async function reserve(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  policy: QuotaPolicy,
  periodKey: string,
  units: number,
  workClass: "normal" | "provisional",
): Promise<ReserveResult> {
  const { db, journal } = deps;
  if (!Number.isInteger(units) || units <= 0 || units > policy.maxUnitsPerReservation) {
    throw new Error(`units must be an integer from 1 to ${policy.maxUnitsPerReservation}`);
  }
  if (policy.enabledFlag) {
    const flags: Flags = await getFlags(db);
    if (!flags[policy.enabledFlag]) return { ok: false, reason: "provider_disabled" };
  }
  const id = newId();
  const provisional = workClass === "provisional" ? 1 : 0;

  const outcome = await guardedBatch(db, ctx, (g) => [
    // Bucket for a new period, created inside the same batch (M10).
    db.prepare(
      `INSERT INTO quota_buckets (provider, period_key, hard_limit, planning_limit, provisional_limit)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${g.where}
       ON CONFLICT (provider, period_key) DO NOTHING`,
    ).bind(policy.provider, periodKey, policy.hardLimit, policy.planningLimit, policy.provisionalLimit),
    // Admission: provisional units count in both totals (M10).
    db.prepare(
      `INSERT INTO quota_reservations (id, provider, period_key, units, class, state, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, 'reserved', ${NOW_MS}, ${NOW_MS} + ?6
         FROM quota_buckets b
        WHERE b.provider = ?2 AND b.period_key = ?3
          AND b.used + b.reserved + ?4 <= b.planning_limit
          AND b.planning_limit <= b.hard_limit
          AND (?7 = 0 OR b.provisional_used + b.provisional_reserved + ?4 <= b.provisional_limit)
          AND ${g.where}`,
    ).bind(id, policy.provider, periodKey, units, workClass, RESERVATION_TTL_MS, provisional),
    db.prepare(
      `UPDATE quota_buckets SET reserved = reserved + ?3,
         provisional_reserved = provisional_reserved + ?3 * ?4
        WHERE provider = ?1 AND period_key = ?2
          AND EXISTS (SELECT 1 FROM quota_reservations WHERE id = ?5) AND ${g.where}`,
    ).bind(policy.provider, periodKey, units, provisional, id),
  ]);
  if (!outcome.ok) return { ok: false, reason: outcome.reason };
  if ((outcome.results[1]!.meta.changes ?? 0) === 0) {
    const bucket = await db
      .prepare(`SELECT used + reserved AS total, planning_limit FROM quota_buckets WHERE provider = ? AND period_key = ?`)
      .bind(policy.provider, periodKey)
      .first<{ total: number; planning_limit: number }>();
    const overall = bucket ? bucket.total + units > bucket.planning_limit : true;
    return { ok: false, reason: overall || !provisional ? "quota_exhausted" : "provisional_exhausted" };
  }

  // Checkpoint both high-water marks before the provider call (design §2.5,
  // F3), so a restore can only over-count. If the journal refuses or fails,
  // give the units back and don't call the provider.
  const bucket = await db
    .prepare(
      `SELECT used + reserved AS total, provisional_used + provisional_reserved AS provisional,
              hard_limit, planning_limit, provisional_limit
         FROM quota_buckets WHERE provider = ? AND period_key = ?`,
    )
    .bind(policy.provider, periodKey)
    .first<{ total: number; provisional: number; hard_limit: number; planning_limit: number; provisional_limit: number }>();
  let written = false;
  try {
    const flags = await readJournalFlagsUncached(journal);
    written = !flags.maintenanceMode && bucket !== null &&
      (await checkpointQuota(journal, flags.journalFence, {
        provider: policy.provider,
        periodKey,
        usedHighWater: bucket.total,
        provisionalHighWater: bucket.provisional,
        hardLimit: bucket.hard_limit,
        planningLimit: bucket.planning_limit,
        provisionalLimit: bucket.provisional_limit,
      }));
  } catch {
    written = false;
  }
  if (!written) {
    await release(db, ctx, id);
    return { ok: false, reason: "journal_refused" };
  }
  return { ok: true, reservationId: id, periodKey };
}

/** Settles a reservation from `from` to `to` (one-way, F8). */
function settle(
  db: D1Database,
  ctx: WriteContext,
  reservationId: string,
  from: "reserved" | "dispatched",
  to: "committed" | "released",
  actualUnits?: number,
) {
  return guardedBatch(db, ctx, (g) => {
    const open = `EXISTS (SELECT 1 FROM quota_reservations WHERE id = ?1 AND state = ?4)`;
    const units = actualUnits ?? null;
    return [
      db.prepare(
        `UPDATE quota_buckets SET
           reserved = reserved - r.units,
           provisional_reserved = provisional_reserved - CASE WHEN r.class = 'provisional' THEN r.units ELSE 0 END,
           used = used + CASE WHEN ?2 = 'committed' THEN COALESCE(?3, r.units) ELSE 0 END,
           provisional_used = provisional_used + CASE WHEN ?2 = 'committed' AND r.class = 'provisional'
                                                      THEN COALESCE(?3, r.units) ELSE 0 END
          FROM (SELECT provider, period_key, units, class FROM quota_reservations WHERE id = ?1) AS r
         WHERE quota_buckets.provider = r.provider AND quota_buckets.period_key = r.period_key
           AND ${open} AND ${g.where}`,
      ).bind(reservationId, to, units, from),
      db.prepare(
        `UPDATE quota_reservations SET state = ?2, settled_at = ${NOW_MS}
          WHERE id = ?1 AND state = ?3 AND ${g.where}`,
      ).bind(reservationId, to, from),
    ];
  });
}

/**
 * Required immediately before the provider call (F8). Succeeds once, only for
 * a reservation that is still `reserved`, unexpired, in the current period,
 * and not within the blackout before the period ends (database clock), so a
 * call is never charged to the wrong billing cycle (F3, follow-up 2).
 */
export async function markDispatched(
  db: D1Database,
  ctx: WriteContext,
  reservationId: string,
  current: Pick<Period, "key" | "endsAt">,
  blackoutMs = BOUNDARY_BLACKOUT_MS,
): Promise<boolean> {
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE quota_reservations SET state = 'dispatched'
        WHERE id = ?1 AND state = 'reserved' AND period_key = ?2 AND expires_at > ${NOW_MS}
          AND ${NOW_MS} + ?4 < ?3 AND ${g.where}`,
    ).bind(reservationId, current.key, current.endsAt, blackoutMs),
  ]);
  return outcome.ok && outcome.results[0]!.meta.changes > 0;
}

/**
 * Moves units from reserved to used, only from `dispatched`. Does nothing if
 * the sweeper already settled the reservation. The provider's actual charge
 * is what counts. An overrun (actual > reserved, follow-up 2) is charged in
 * full, re-checkpointed in the journal, and alerted: warning above the
 * planning limit, critical at the hard limit. Admission already refuses new
 * work once the planning limit is reached.
 */
export async function commit(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  reservationId: string,
  actualUnits?: number,
): Promise<boolean> {
  const { db } = deps;
  if (actualUnits !== undefined && (!Number.isInteger(actualUnits) || actualUnits < 0)) {
    throw new Error("actualUnits must be a non-negative integer");
  }
  const reservation = await db
    .prepare(`SELECT provider, period_key, units FROM quota_reservations WHERE id = ?`)
    .bind(reservationId)
    .first<{ provider: string; period_key: string; units: number }>();
  const outcome = await settle(db, ctx, reservationId, "dispatched", "committed", actualUnits);
  const committed = outcome.ok && outcome.results[1]!.meta.changes > 0;
  if (committed && reservation && actualUnits !== undefined && actualUnits > reservation.units) {
    await recordOverrun(deps, ctx, reservation.provider, reservation.period_key);
  }
  return committed;
}

async function recordOverrun(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  provider: string,
  periodKey: string,
): Promise<void> {
  const { db, journal } = deps;
  const bucket = await db
    .prepare(
      `SELECT used + reserved AS total, provisional_used + provisional_reserved AS provisional,
              hard_limit, planning_limit, provisional_limit
         FROM quota_buckets WHERE provider = ? AND period_key = ?`,
    )
    .bind(provider, periodKey)
    .first<{ total: number; provisional: number; hard_limit: number; planning_limit: number; provisional_limit: number }>();
  if (!bucket) return;
  let checkpointed = false;
  try {
    const flags = await readJournalFlagsUncached(journal);
    checkpointed = !flags.maintenanceMode && (await checkpointQuota(journal, flags.journalFence, {
      provider, periodKey, usedHighWater: bucket.total, provisionalHighWater: bucket.provisional,
      hardLimit: bucket.hard_limit, planningLimit: bucket.planning_limit, provisionalLimit: bucket.provisional_limit,
    }));
  } catch {
    checkpointed = false;
  }
  await raiseAlert(db, ctx, `quota_overrun:${provider}`,
    bucket.total >= bucket.hard_limit || !checkpointed ? "critical" : "warning");
}

/** Returns units. Only from `reserved`: a dispatched call can't be released. */
export async function release(db: D1Database, ctx: WriteContext, reservationId: string) {
  const outcome = await settle(db, ctx, reservationId, "reserved", "released");
  return outcome.ok && outcome.results[1]!.meta.changes > 0;
}

/** Sweeper: expired reservations (reserved or dispatched) count as used,
 *  since the call may have reached the provider. */
export async function settleExpired(db: D1Database, ctx: WriteContext, limit = 100): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT id FROM quota_reservations
        WHERE state IN ('reserved','dispatched') AND expires_at < ${NOW_MS} LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string }>();
  let settled = 0;
  for (const { id } of results) {
    const outcome = await guardedBatch(db, ctx, (g) => [
      db.prepare(
        `UPDATE quota_buckets SET
           reserved = reserved - r.units,
           provisional_reserved = provisional_reserved - CASE WHEN r.class = 'provisional' THEN r.units ELSE 0 END,
           used = used + r.units,
           provisional_used = provisional_used + CASE WHEN r.class = 'provisional' THEN r.units ELSE 0 END
          FROM (SELECT provider, period_key, units, class FROM quota_reservations
                 WHERE id = ?1 AND state IN ('reserved','dispatched') AND expires_at < ${NOW_MS}) AS r
         WHERE quota_buckets.provider = r.provider AND quota_buckets.period_key = r.period_key AND ${g.where}`,
      ).bind(id),
      db.prepare(
        `UPDATE quota_reservations SET state = 'expired', settled_at = ${NOW_MS}
          WHERE id = ?1 AND state IN ('reserved','dispatched') AND expires_at < ${NOW_MS} AND ${g.where}`,
      ).bind(id),
    ]);
    if (outcome.ok && outcome.results[1]!.meta.changes > 0) settled++;
  }
  return settled;
}

/** Provider usage header: raises `used`, never lowers it. */
export async function reconcileFromHeader(
  db: D1Database,
  ctx: WriteContext,
  provider: string,
  periodKey: string,
  providerUsed: number,
) {
  return guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE quota_buckets SET used = MAX(used, ?3)
        WHERE provider = ?1 AND period_key = ?2 AND ${g.where}`,
    ).bind(provider, periodKey, providerUsed),
  ]);
}

export { newId };
