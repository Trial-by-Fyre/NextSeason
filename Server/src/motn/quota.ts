// What MotN's quota headers mean, and how fast the month may be spent (#26 §4.6).

import { guardedBatch, type WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import { log } from "../log";
import { quietly, raiseAlert, resolveAlert } from "../ops";
import { COUNT_NOT_SAVED, reconcileFromHeader, settleReply, type Period } from "../quota";
import { DAY, HOUR } from "../tvmaze/seasons";
import type { MotnResult } from "./client";

/** MotN may reset a little late, so a new period starts with a pause as well. */
export const START_BLACKOUT_MS = HOUR;
const BAD_HEADERS_TO_STOP = 3;
const UNEXPLAINED_PER_DAY = 20;

export type StopReason = "key_refused" | "granted_lower" | "reset_mismatch" | "reset_unconfirmed" | "headers_missing";

/** Stops all calls until the owner switches MotN on again. A failed write is
 *  tried again at once. False if none worked. */
async function stopCalls(db: D1Database, ctx: WriteContext, reason: StopReason): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const outcome = await guardedBatch(db, ctx, (g) => [db.prepare(
      `UPDATE provider_state SET stopped_reason = ?, stopped_at = ${NOW_MS} WHERE provider = 'motn' AND stopped_reason IS NULL AND ${g.where}`,
    ).bind(reason)]).catch(() => null);
    if (outcome) return outcome.ok;
  }
  return false;
}
export const STOPPED = (reason: string) => `motn_stopped:${reason}`;

/** Alerts and statistics about a reply. They wait until everything that decides
 *  about further calls is written, and none of them can fail the others. */
type Later = (() => Promise<unknown>)[];

/**
 * Applies one reply's headers to the period the call was made in, so a late
 * reply can't touch the next one. Returns false if calls must stop. Until this
 * has recorded everything, the call counts as unread and no other can start.
 * Never throws.
 */
export async function applyHeaders(
  deps: { db: D1Database; journal: D1Database }, ctx: WriteContext, period: Period, hardLimit: number, result: MotnResult<unknown>,
): Promise<boolean> {
  const { db } = deps;
  const later: Later = [];
  // The count first, so that a stop can't lose it: the owner may switch MotN on
  // again before looking at the dashboard.
  const count = await recordCount(deps, ctx, period, result, later);
  const { goOn, recorded } = await judge(db, ctx, period, hardLimit, result, later);
  let settled = false;
  if (recorded && count !== "lost") {
    settled = await settleReply(db, ctx, "motn", period.key, count !== "none").catch(() => false);
    // The reply before was never read, and this one has no count either.
    if (!settled) later.push(() => raiseAlert(db, ctx, COUNT_NOT_SAVED("motn"), "critical"));
  }
  for (const work of later) await quietly(work);
  return goOn && settled && count !== "unsaved";
}

/** none: no valid count for this period. unsaved: only the main database has
 *  it, and no call is made until the journal does. lost: not known to be saved. */
async function recordCount(
  deps: { db: D1Database; journal: D1Database }, ctx: WriteContext, period: Period, result: MotnResult<unknown>, later: Later,
): Promise<"none" | "saved" | "unsaved" | "lost"> {
  const { used, resetAt } = result.quota ?? { used: null, resetAt: null };
  if (used === null || resetAt !== period.endsAt) return "none";
  const { ok, kept, unexplained } = await reconcileFromHeader(deps, ctx, "motn", period.key, used)
    .catch(() => ({ ok: false, kept: false, unexplained: 0 }));
  if (unexplained > 0 && (ok || kept)) later.push(() => noteUnexplained(deps.db, ctx, unexplained));
  if (ok) {
    later.push(() => resolveAlert(deps.db, ctx, COUNT_NOT_SAVED("motn")));
    return "saved";
  }
  log("motn_quota", { kind: "not_reconciled", used });
  later.push(() => raiseAlert(deps.db, ctx, COUNT_NOT_SAVED("motn"), "critical"));
  return kept ? "unsaved" : "lost";
}

async function judge(
  db: D1Database, ctx: WriteContext, period: Period, hardLimit: number, result: MotnResult<unknown>, later: Later,
): Promise<{ goOn: boolean; recorded: boolean }> {
  const stop = async (reason: StopReason) => {
    later.push(() => raiseAlert(db, ctx, STOPPED(reason), "critical"));
    return { goOn: false, recorded: await stopCalls(db, ctx, reason) };
  };
  if (!result.ok && result.scope === "stop") return stop("key_refused");
  // Only a 200 or a 404 must have them.
  const answered = result.ok || result.code === "not_found" || result.code === "incomplete" || result.code === "too_large";
  const { granted, used, resetAt } = result.quota ?? { granted: null, used: null, resetAt: null };
  if (granted !== null && granted < hardLimit) return stop("granted_lower");
  if (granted !== null && granted > hardLimit) log("motn_quota", { kind: "granted_higher", count: granted });
  if (resetAt !== null && resetAt !== period.endsAt) return stop("reset_mismatch");
  if (!answered) return { goOn: true, recorded: true };

  const missing = granted === null || used === null || resetAt === null;
  if (missing) log("motn_quota", { kind: "header_missing" });
  const row = await db.prepare(
    `SELECT (SELECT bad_headers FROM provider_state WHERE provider = 'motn') AS bad,
            (SELECT confirmed_at FROM quota_buckets WHERE provider = 'motn' AND period_key = ?) AS confirmed`,
  ).bind(period.key).first<{ bad: number; confirmed: number | null }>().catch(() => null);
  if (!row) return { goOn: false, recorded: false }; // can't be judged now: the reply stays unread
  const bad = missing ? row.bad + 1 : 0;
  const noted = await guardedBatch(db, ctx, (g) => [
    db.prepare(`UPDATE provider_state SET bad_headers = ? WHERE provider = 'motn' AND ${g.where}`).bind(bad),
    ...(resetAt !== null ? [db.prepare(
      `UPDATE quota_buckets SET confirmed_at = ${NOW_MS} WHERE provider = 'motn' AND period_key = ? AND confirmed_at IS NULL AND ${g.where}`,
    ).bind(period.key)] : []),
  ]).catch(() => null);
  if (resetAt === null && row.confirmed === null) return stop("reset_unconfirmed");
  if (bad >= BAD_HEADERS_TO_STOP) return stop("headers_missing");
  if (row.confirmed === null) later.push(() => resolveAlert(db, ctx, "motn_period_unconfirmed"));
  return { goOn: noted !== null, recorded: noted?.ok === true };
}

/** Use that our calls don't explain: lookups by hand, or a second caller. */
async function noteUnexplained(db: D1Database, ctx: WriteContext, units: number): Promise<void> {
  log("motn_quota", { kind: "unexplained_use", count: units });
  const today = `(${NOW_MS} / ${DAY}) * ${DAY}`;
  const outcome = await guardedBatch(db, ctx, (g) => [db.prepare(
    `INSERT INTO counters (name, window_start, count) SELECT 'motn_unexplained', ${today}, ?1 WHERE ${g.where}
     ON CONFLICT (name, window_start) DO UPDATE SET count = count + excluded.count RETURNING count`,
  ).bind(units)]);
  const total = outcome.ok ? (outcome.results[0]!.results[0] as { count: number } | undefined)?.count ?? 0 : 0;
  if (total > UNEXPLAINED_PER_DAY) await raiseAlert(db, ctx, "motn_unexplained_use", "warning");
}

/** What today may still spend. Whatever a day leaves goes to the later ones. */
export interface Allowance {
  /** For lookups tied to a moment, such as a release. */
  urgent: number;
  /** For everything else: part of the day stays free for those. */
  routine: number;
  /** Of the routine ones, those for shows never looked up before. */
  baselines: number;
}

export async function readAllowance(db: D1Database, period: Period, planningLimit: number, now: number): Promise<Allowance> {
  const row = await db.prepare(
    `SELECT (SELECT planning_limit - used - reserved FROM quota_buckets WHERE provider = 'motn' AND period_key = ?1) AS left,
       (SELECT COUNT(*) FROM quota_reservations WHERE provider = 'motn' AND period_key = ?1 AND state <> 'released' AND created_at > ?2) AS day,
       (SELECT COUNT(*) FROM quota_reservations WHERE provider = 'motn' AND period_key = ?1 AND state <> 'released' AND created_at > ?3) AS hour,
       (SELECT COUNT(*) FROM motn_shows WHERE first_asked_at > ?2) AS baselines`,
  ).bind(period.key, now - DAY, now - HOUR).first<{ left: number | null; day: number; hour: number; baselines: number }>();
  return allowance({ ...row!, left: row!.left ?? planningLimit }, period.endsAt - now);
}

export function allowance(spent: { left: number; day: number; hour: number; baselines: number }, msLeft: number): Allowance {
  if (spent.left <= 0) return { urgent: 0, routine: 0, baselines: 0 };
  // Counting back what the last day already used keeps the day's size steady.
  const perDay = Math.max(1, Math.floor(((spent.left + spent.day) * 0.9) / Math.max(1, msLeft / DAY)));
  const urgent = Math.max(0, Math.min(spent.left, perDay - spent.day));
  const perHour = Math.max(1, Math.ceil(perDay / 8));
  const routine = Math.max(0, Math.min(urgent, Math.max(1, Math.floor(perDay * 0.8)) - spent.day, perHour - spent.hour));
  return { urgent, routine, baselines: Math.max(0, Math.min(routine, Math.max(1, Math.floor(perDay / 2)) - spent.baselines)) };
}
