// Heartbeats, deduplicated alerts and usage metering (design §8).

import { guardedBatch, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import { errorCode, log } from "./log";

export type Severity = "info" | "warning" | "critical";

/** Opens or bumps an alert. Best-effort: a fenced context just logs. */
export async function raiseAlert(
  db: D1Database,
  ctx: WriteContext,
  key: string,
  severity: Severity,
): Promise<void> {
  log("alert", { key, severity });
  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO alerts (key, severity, first_at, last_at, count, state)
       SELECT ?1, ?2, ${NOW_MS}, ${NOW_MS}, 1, 'open' WHERE ${g.where}
       ON CONFLICT (key) DO UPDATE SET
         last_at = excluded.last_at,
         count = CASE WHEN alerts.state = 'open' THEN alerts.count + 1 ELSE 1 END,
         first_at = CASE WHEN alerts.state = 'open' THEN alerts.first_at ELSE excluded.first_at END,
         severity = excluded.severity, state = 'open', resolved_at = NULL`,
    ).bind(key, severity),
  ]);
}

/** For alerts and statistics that must never keep required work from being done. */
export async function quietly(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log("side_write_failed", { code: errorCode(error) });
  }
}

export async function resolveAlert(db: D1Database, ctx: WriteContext, key: string): Promise<void> {
  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE alerts SET state = 'resolved', resolved_at = ${NOW_MS}
        WHERE key = ? AND state = 'open' AND ${g.where}`,
    ).bind(key),
  ]);
}

export async function heartbeatStart(db: D1Database, ctx: WriteContext, name: string, intervalMs: number) {
  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO heartbeats (name, interval_ms, last_started_at, runs)
       SELECT ?1, ?2, ${NOW_MS}, 1 WHERE ${g.where}
       ON CONFLICT (name) DO UPDATE SET interval_ms = excluded.interval_ms,
         last_started_at = excluded.last_started_at, runs = heartbeats.runs + 1`,
    ).bind(name, intervalMs),
  ]);
}

export async function heartbeatFinish(
  db: D1Database,
  ctx: WriteContext,
  name: string,
  errorCode?: string,
) {
  await guardedBatch(db, ctx, (g) => [
    errorCode
      ? db.prepare(
          `UPDATE heartbeats SET last_error_at = ${NOW_MS}, last_error_code = ? WHERE name = ? AND ${g.where}`,
        ).bind(errorCode, name)
      : db.prepare(
          `UPDATE heartbeats SET last_success_at = ${NOW_MS} WHERE name = ? AND ${g.where}`,
        ).bind(name),
  ]);
}

/** Consumer heartbeat names; written once per queue batch. */
export const CONSUMER_HEARTBEATS = ["consumer", "dlq_consumer"];
/** Work counts as waiting for a consumer once it has been enqueued this long. */
const CONSUMER_WAIT_MS = 15 * 60 * 1000;
const ENQUEUED_EXPECTATION_MS = 3 * 60 * 60 * 1000;

/**
 * Alerts once per stale heartbeat (deduplicated). Quiet during maintenance
 * (L13), for dispatch while it is disabled, and for consumers unless work is
 * waiting for them: an idle consumer is not a failure (F10).
 */
export async function watchdog(
  db: D1Database,
  ctx: WriteContext,
  options: { maintenance: boolean; dispatchEnabled: boolean; tvmazeEnabled?: boolean; motnEnabled?: boolean; pushEnabled?: boolean },
): Promise<string[]> {
  if (options.maintenance) return [];
  const { results } = await db
    .prepare(
      // A job on its first run has no success yet: judge it by its start, so
      // a new deployment (or the maintenance job running this check) does not
      // flag itself. After a failed first run (runs > 1, still no success) it
      // is stale at once.
      `SELECT name FROM heartbeats
        WHERE CASE
          WHEN last_success_at IS NOT NULL THEN last_success_at + 3 * interval_ms < ${NOW_MS}
          WHEN runs <= 1 THEN COALESCE(last_started_at, 0) + 3 * interval_ms < ${NOW_MS}
          ELSE 1 END`,
    )
    .all<{ name: string }>();
  let names = results.map((r) => r.name);
  if (!options.dispatchEnabled) names = names.filter((n) => n !== "dispatch");
  // The provider and push Workers run their jobs only while switched on. They are
  // separate, so a missing deployment or cron leaves no heartbeat at all: that
  // counts as stale too, once it has had time to start.
  for (const [name, enabled, grace] of [
    ["tvmaze", options.tvmazeEnabled, 6 * 60_000], ["motn", options.motnEnabled, 45 * 60_000], // three runs each
    ["push", options.pushEnabled, 6 * 60_000],
  ] as const) {
    if (!enabled || (await justSwitchedOn(db, `${name}_enabled`, grace))) names = names.filter((n) => n !== name);
    else if (!(await db.prepare(`SELECT 1 AS h FROM heartbeats WHERE name = ?`).bind(name).first())) names.push(name);
  }
  if (names.some((n) => CONSUMER_HEARTBEATS.includes(n))) {
    // Enqueued rows carry expected_by = enqueued_at + 3 h (outbox_inflight index).
    const waiting = await db
      .prepare(`SELECT 1 AS w FROM outbox WHERE state = 'enqueued' AND expected_by < ${NOW_MS} + ? LIMIT 1`)
      .bind(ENQUEUED_EXPECTATION_MS - CONSUMER_WAIT_MS)
      .first<{ w: number }>();
    if (!waiting) names = names.filter((n) => !CONSUMER_HEARTBEATS.includes(n));
  }
  for (const name of names) await raiseAlert(db, ctx, `heartbeat_stale:${name}`, "warning");
  return names;
}

async function justSwitchedOn(db: D1Database, key: string, graceMs: number): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS j FROM config_ops WHERE key = ?1 AND at > ${NOW_MS} - ?2 LIMIT 1`)
    .bind(key, graceMs).first()) !== null;
}

export interface UsageDelta {
  invocations?: number;
  queueMessages?: number;
  providerCalls?: number;
}

/** One upsert per invocation with the D1 rows it used (design §8). */
export async function flushUsage(
  db: D1Database,
  ctx: WriteContext,
  component: string,
  delta: UsageDelta = {},
): Promise<void> {
  const { rowsRead, rowsWritten } = ctx.usage;
  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO usage_daily (day, component, invocations, d1_rows_read, d1_rows_written,
         queue_messages, provider_calls)
       SELECT date(${NOW_MS} / 1000, 'unixepoch'), ?1, ?2, ?3, ?4, ?5, ?6 WHERE ${g.where}
       ON CONFLICT (day, component) DO UPDATE SET
         invocations = invocations + excluded.invocations,
         d1_rows_read = d1_rows_read + excluded.d1_rows_read,
         d1_rows_written = d1_rows_written + excluded.d1_rows_written,
         queue_messages = queue_messages + excluded.queue_messages,
         provider_calls = provider_calls + excluded.provider_calls`,
    ).bind(
      component, delta.invocations ?? 1, rowsRead, rowsWritten,
      delta.queueMessages ?? 0, delta.providerCalls ?? 0,
    ),
  ]);
  ctx.usage.rowsRead = 0;
  ctx.usage.rowsWritten = 0;
}

/** Daily count of installations on the legacy (pre-iOS 27) App Attest path,
 *  by class and status, plus flagged links held by beta's capped
 *  sandbox_store_build class (Dec 30 validation follow-up). Read-only; logged
 *  as `attestation_report`. Legacy installations can be suspended through the
 *  usual owner requests; this report is how an operator finds them. */
export async function reportLegacyAttestations(db: D1Database): Promise<{
  legacy: Record<string, number>; flaggedSandboxStoreLinks: number;
}> {
  const rows = await db.prepare(
    `SELECT COALESCE(class, 'none') AS class, status, COUNT(*) AS n FROM installations
      WHERE attestation_state = 'verified_legacy' AND status IN ('active','provisional','suspended')
      GROUP BY class, status`,
  ).all<{ class: string; status: string; n: number }>();
  const legacy: Record<string, number> = {};
  for (const r of rows.results) legacy[`${r.class}:${r.status}`] = r.n;
  const flagged = await db.prepare(
    `SELECT COUNT(*) AS n FROM entitlement_links l JOIN installations i ON i.id = l.installation_id
      WHERE l.flagged = 1 AND i.class = 'sandbox_store_build'`,
  ).first<{ n: number }>();
  const report = { legacy, flaggedSandboxStoreLinks: flagged?.n ?? 0 };
  // One line per class and status, using allowlisted fields only.
  for (const r of rows.results) log("attestation_report", { kind: `legacy:${r.class}`, status: r.status, count: r.n });
  log("attestation_report", { kind: "flagged_sandbox_store_links", count: report.flaggedSandboxStoreLinks });
  return report;
}
