// Provider quota reservations (design §7.1). A reservation is admitted only if
// it fits under the planning limit (and, for provisional work, also under the
// provisional reserve). D1 executes one batch at a time per database, so
// concurrent reservations can't exceed a limit.

import { getFlags, type Flags } from "./config";
import { checkpointQuota, readJournalFlagsUncached } from "./journal";
import { guardedBatch, type WriteContext } from "./db/guarded";
import { quietly, raiseAlert, resolveAlert } from "./ops";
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
  /** This backend must hold the provider account, and a new period's first call
   *  goes alone until its reply confirms the reset date (#26 §4.6). */
  exclusiveAccount?: boolean;
}

/** MotN Free plan [P #18]: planning 800 of 1,000, provisional ≤ 80. Limits
 *  change only through the owner action `motn_limits` (motnPolicy). */
export const MOTN_POLICY: QuotaPolicy = {
  provider: "motn",
  hardLimit: 1000,
  planningLimit: 800,
  provisionalLimit: 80,
  maxUnitsPerReservation: 5,
  enabledFlag: "motnEnabled",
  exclusiveAccount: true,
};

export const motnPolicy = (flags: Flags): QuotaPolicy => ({
  ...MOTN_POLICY, hardLimit: flags.motnHardLimit, planningLimit: flags.motnPlanningLimit,
  provisionalLimit: flags.motnProvisionalLimit,
});

/** A period's first call may be tried this often if no reply comes at all, and
 *  then once a day, so an outage at the reset can't cost the month. */
export const UNCONFIRMED_TRIES = 5;
/** After a call whose reply was never dealt with, the next may be tried. Its
 *  reply has the provider's count again. */
const UNREAD_REPLY_MS = 60 * 60 * 1000;
export const COUNT_NOT_SAVED = (provider: string) => `quota_count_not_saved:${provider}`;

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
        | "fenced" | "expired" | "installation_changed" | "journal_refused"
        /** This backend doesn't hold the account, or its calls were stopped. */
        | "not_active"
        /** The period's first reply hasn't confirmed the reset date yet. */
        | "period_unconfirmed"
        /** The two databases disagree about an owner's correction. */
        | "correction_unresolved"
        /** The provider's own count isn't safely recorded yet. */
        | "count_not_saved";
    };

/**
 * Compares the main database with the journal before a reservation (#26 §4.6,
 * §4.7). The journal gets the provider's own count first, so if the second
 * write failed, the count is raised here. A different correction epoch means an
 * unfinished correction: nothing may be reserved.
 */
async function agreesWithJournal(
  deps: { db: D1Database; journal: D1Database }, ctx: WriteContext, provider: string, periodKey: string,
): Promise<true | "journal_refused" | "correction_unresolved" | "count_not_saved"> {
  let saved: { correction_epoch: number; provider_used_seen: number } | null;
  try {
    saved = await deps.journal.prepare(
      `SELECT correction_epoch, provider_used_seen FROM quota_checkpoints WHERE provider = ? AND period_key = ?`,
    ).bind(provider, periodKey).first();
  } catch {
    return "journal_refused";
  }
  const bucket = await deps.db.prepare(
    `SELECT correction_epoch, provider_used_seen, unsaved_used FROM quota_buckets WHERE provider = ? AND period_key = ?`,
  ).bind(provider, periodKey).first<{ correction_epoch: number; provider_used_seen: number; unsaved_used: number | null }>();
  if ((saved?.correction_epoch ?? 0) !== (bucket?.correction_epoch ?? 0)) return "correction_unresolved";
  if (bucket && bucket.unsaved_used !== null) {
    if (!(await reconcileFromHeader(deps, ctx, provider, periodKey, bucket.unsaved_used)).ok) return "count_not_saved";
    await quietly(() => resolveAlert(deps.db, ctx, COUNT_NOT_SAVED(provider)));
  }
  const seen = saved?.provider_used_seen ?? 0;
  if (seen <= (bucket?.provider_used_seen ?? 0)) return true;
  if (!bucket) return "journal_refused"; // only a restore's step 6 may recreate it
  const raised = await guardedBatch(deps.db, ctx, (g) => [deps.db.prepare(
    `UPDATE quota_buckets SET used = MAX(used, ?3), counted_at_seen = MAX(used, ?3), provider_used_seen = ?3
      WHERE provider = ?1 AND period_key = ?2 AND provider_used_seen < ?3 AND ${g.where}`,
  ).bind(provider, periodKey, seen)]);
  return raised.ok ? true : "journal_refused";
}

/** SQL: the provider is switched on and, for an exclusive account, held here. */
function mayCall(policy: QuotaPolicy): string {
  const on = policy.enabledFlag
    ? `(SELECT value FROM config WHERE key = '${policy.enabledFlag === "motnEnabled" ? "motn_enabled" : "tvmaze_enabled"}') = '1'` : "1";
  return policy.exclusiveAccount
    ? `(${on} AND EXISTS (SELECT 1 FROM provider_state s WHERE s.provider = '${policy.provider}' AND s.activated_at IS NOT NULL AND s.stopped_reason IS NULL))` : on;
}

export async function reserve(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  policy: QuotaPolicy,
  periodKey: string,
  units: number,
  workClass: "normal" | "provisional",
): Promise<ReserveResult> {
  const { db } = deps;
  if (!Number.isInteger(units) || units <= 0 || units > policy.maxUnitsPerReservation) {
    throw new Error(`units must be an integer from 1 to ${policy.maxUnitsPerReservation}`);
  }
  if (policy.enabledFlag) {
    const flags: Flags = await getFlags(db);
    if (!flags[policy.enabledFlag]) return { ok: false, reason: "provider_disabled" };
  }
  const agrees = await agreesWithJournal(deps, ctx, policy.provider, periodKey);
  if (agrees !== true) return { ok: false, reason: agrees };
  // Checked again inside the batch, so an owner action that needs MotN to be off
  // can't overlap a reservation.
  const allowed = mayCall(policy);
  const settled = `(b.unsaved_used IS NULL AND COALESCE(b.reading_since, 0) < ${NOW_MS} - ${UNREAD_REPLY_MS})`;
  const tries = `SELECT COUNT(*) FROM quota_reservations q WHERE q.provider = ?2 AND q.period_key = ?3 AND q.state <> 'released'`;
  const confirmed = `(b.confirmed_at IS NOT NULL OR (b.reserved = 0 AND (
    ${UNCONFIRMED_TRIES} > (${tries} AND q.created_at >= (SELECT resumed_at FROM provider_state WHERE provider = ?2))
    OR (${tries} AND q.created_at > ${NOW_MS} - 86400000) = 0)))`;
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
          AND ${allowed} ${policy.exclusiveAccount ? `AND ${confirmed} AND ${settled}` : ""}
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
      .prepare(
        `SELECT used + reserved AS total, planning_limit, confirmed_at, ${settled} AS settled,
                provisional_used + provisional_reserved AS provisional, provisional_limit,
                (SELECT activated_at IS NOT NULL AND stopped_reason IS NULL FROM provider_state WHERE provider = ?1) AS active
           FROM quota_buckets b WHERE provider = ?1 AND period_key = ?2`,
      )
      .bind(policy.provider, periodKey)
      .first<{ total: number; planning_limit: number; confirmed_at: number | null; settled: number; provisional: number; provisional_limit: number; active: number | null }>();
    if (policy.exclusiveAccount && !bucket?.active) return { ok: false, reason: "not_active" };
    if (!bucket || bucket.total + units > bucket.planning_limit) return { ok: false, reason: "quota_exhausted" };
    if (provisional && bucket.provisional + units > bucket.provisional_limit) return { ok: false, reason: "provisional_exhausted" };
    if (policy.exclusiveAccount && !bucket.settled) return { ok: false, reason: "count_not_saved" };
    if (policy.exclusiveAccount && bucket.confirmed_at === null) return { ok: false, reason: "period_unconfirmed" };
    return { ok: false, reason: policy.enabledFlag ? "provider_disabled" : "quota_exhausted" };
  }

  // Checkpoint both high-water marks before the provider call (design §2.5,
  // F3), so a restore can only over-count. If the journal refuses or fails,
  // give the units back and don't call the provider.
  const written = await checkpointBucket(deps, policy.provider, periodKey);
  if (!written) {
    await release(db, ctx, id);
    return { ok: false, reason: "journal_refused" };
  }
  return { ok: true, reservationId: id, periodKey };
}

interface BucketRow {
  total: number; provisional: number; hard_limit: number; planning_limit: number; provisional_limit: number;
  correction_epoch: number; provider_used_seen: number;
}

const readBucket = (db: D1Database, provider: string, periodKey: string) => db.prepare(
  `SELECT used + reserved AS total, provisional_used + provisional_reserved AS provisional,
          hard_limit, planning_limit, provisional_limit, correction_epoch, provider_used_seen
     FROM quota_buckets WHERE provider = ? AND period_key = ?`,
).bind(provider, periodKey).first<BucketRow>();

/** Copies the bucket's high-water marks to the journal, or higher ones the
 *  main database doesn't have yet. False if the journal refused or failed. */
async function checkpointBucket(
  deps: { db: D1Database; journal: D1Database }, provider: string, periodKey: string, providerUsed = 0,
): Promise<boolean> {
  try {
    const bucket = await readBucket(deps.db, provider, periodKey);
    const flags = await readJournalFlagsUncached(deps.journal);
    return bucket !== null && !flags.maintenanceMode && await checkpointQuota(deps.journal, flags.journalFence, {
      provider, periodKey, usedHighWater: Math.max(bucket.total, providerUsed), provisionalHighWater: bucket.provisional,
      hardLimit: bucket.hard_limit, planningLimit: bucket.planning_limit, provisionalLimit: bucket.provisional_limit,
      correctionEpoch: bucket.correction_epoch, providerUsedSeen: Math.max(bucket.provider_used_seen, providerUsed),
    });
  } catch {
    return false;
  }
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
 *
 * With `last.policy`, the switch and the account are checked in the same step,
 * and so is `last.onlyIf`, an SQL condition such as the demand for the call
 * (#26 §2.1). It also marks the reply as unread until `settleReply`, and
 * `last.also` can note the attempt, in case the Worker dies during the call.
 */
export async function markDispatched(
  db: D1Database,
  ctx: WriteContext,
  reservationId: string,
  current: Pick<Period, "key" | "endsAt">,
  blackoutMs = BOUNDARY_BLACKOUT_MS,
  last?: { policy: QuotaPolicy; onlyIf: string; also?: (condition: string) => D1PreparedStatement },
): Promise<boolean> {
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE quota_reservations SET state = 'dispatched'
        WHERE id = ?1 AND state = 'reserved' AND period_key = ?2 AND expires_at > ${NOW_MS}
          AND ${NOW_MS} + ?4 < ?3 ${last ? `AND ${mayCall(last.policy)} AND (${last.onlyIf})` : ""} AND ${g.where}`,
    ).bind(reservationId, current.key, current.endsAt, blackoutMs),
    ...(last ? [db.prepare(
      `UPDATE quota_buckets SET recovering = MAX(recovering, reading_since IS NOT NULL), reading_since = ${NOW_MS} WHERE provider = ?1 AND period_key = ?2
          AND EXISTS (SELECT 1 FROM quota_reservations WHERE id = ?3 AND state = 'dispatched') AND ${g.where}`,
    ).bind(last.policy.provider, current.key, reservationId),
    ...(last.also ? [last.also(`EXISTS (SELECT 1 FROM quota_reservations WHERE id = '${reservationId}' AND state = 'dispatched') AND ${g.where}`)] : [])] : []),
  ]);
  return outcome.ok && outcome.results[0]!.meta.changes > 0;
}

/**
 * The reply was dealt with, so calls may go on. `counted`: it had a valid count
 * for this period, and at least one database has it. After an earlier reply that
 * was never read, nothing less will do. False if the wait goes on.
 */
export async function settleReply(db: D1Database, ctx: WriteContext, provider: string, periodKey: string, counted: boolean): Promise<boolean> {
  const outcome = await guardedBatch(db, ctx, (g) => [db.prepare(
    `UPDATE quota_buckets SET reading_since = NULL, recovering = 0
      WHERE provider = ?1 AND period_key = ?2 AND (?3 = 1 OR recovering = 0) AND ${g.where}`,
  ).bind(provider, periodKey, counted ? 1 : 0)]);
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
  const { db } = deps;
  const checkpointed = await checkpointBucket(deps, provider, periodKey);
  const bucket = await readBucket(db, provider, periodKey);
  if (!bucket) return;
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

/**
 * The provider's own count (#26 §4.6): raises ours, never lowers it. The journal
 * is written first, so a restore, or a failure of the second write, can't lose
 * it. If the journal can't be written, the main database keeps the figure as
 * unsaved, and no reservation is made until it is in the journal. `kept`: at
 * least one database has it. Also returns how much our own calls don't explain.
 */
export async function reconcileFromHeader(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  provider: string,
  periodKey: string,
  providerUsed: number,
): Promise<{ ok: boolean; kept: boolean; unexplained: number }> {
  const bucket = await deps.db.prepare(
    `SELECT used, provider_used_seen, counted_at_seen FROM quota_buckets WHERE provider = ? AND period_key = ?`,
  ).bind(provider, periodKey).first<{ used: number; provider_used_seen: number; counted_at_seen: number }>();
  if (!bucket) return { ok: false, kept: false, unexplained: 0 };
  if (providerUsed <= bucket.provider_used_seen) {
    // Known already, for example from the journal after a restore.
    const cleared = await guardedBatch(deps.db, ctx, (g) => [deps.db.prepare(
      `UPDATE quota_buckets SET unsaved_used = NULL WHERE provider = ?1 AND period_key = ?2 AND unsaved_used <= provider_used_seen AND ${g.where}`,
    ).bind(provider, periodKey)]);
    return { ok: cleared.ok, kept: true, unexplained: 0 };
  }
  const unexplained = Math.max(0, providerUsed - bucket.provider_used_seen - (bucket.used - bucket.counted_at_seen));
  if (!(await checkpointBucket(deps, provider, periodKey, providerUsed))) {
    const kept = await guardedBatch(deps.db, ctx, (g) => [deps.db.prepare(
      `UPDATE quota_buckets SET unsaved_used = MAX(COALESCE(unsaved_used, 0), ?3) WHERE provider = ?1 AND period_key = ?2 AND ${g.where}`,
    ).bind(provider, periodKey, providerUsed)]).catch(() => null);
    return { ok: false, kept: kept?.ok === true, unexplained };
  }
  const outcome = await guardedBatch(deps.db, ctx, (g) => [
    deps.db.prepare(
      `UPDATE quota_buckets SET used = MAX(used, ?3), counted_at_seen = MAX(used, ?3), provider_used_seen = MAX(provider_used_seen, ?3),
              unsaved_used = CASE WHEN unsaved_used > ?3 THEN unsaved_used END
        WHERE provider = ?1 AND period_key = ?2 AND ${g.where}`,
    ).bind(provider, periodKey, providerUsed),
  ]);
  return { ok: outcome.ok, kept: true, unexplained };
}

export { newId };
