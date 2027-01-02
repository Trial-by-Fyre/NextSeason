// GET /v1/installations/current (spec §7.2, Phase 2 §8): computed fresh.
// serverPushEnabled stays false until the owner turns push_enabled on.

import { guardedBatch } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import { requireAuth, type RequestContext } from "./http/context";
import { json } from "./http/errors";
import { computePlan } from "./entitlements/plan";
import { inRollout } from "./demand";
import { ADMISSIONS_PER_INSTALLATION_DAILY } from "./admission";
import { eligibleShows } from "./projection";
import { DAY_MS, RANDOM_TOKEN } from "./security/sql";

const READINESS_MS = 72 * 3_600_000;
/** A show whose TVMaze data was last validated longer ago
 *  isn't monitored, nor is any show while the provider is off (#26 §3.5). */
const STALE_MS = 48 * 3_600_000;

/** Q1: readiness never promises past what is already known to end sooner:
 *  the earliest of 72 hours, the plan's own validity (verified expiry or the
 *  derived grace deadline) and the provisional registration's expiry. */
export function readinessValidUntil(now: number, planValidUntil: number | null, provisionalExpiresAt: number | null): number {
  const known = [planValidUntil, provisionalExpiresAt].filter((v): v is number => v !== null);
  return Math.max(now, Math.min(now + READINESS_MS, ...known));
}

/** New whenever the show's monitoring begins again, also after a break that the
 *  app never saw: what it knows about the handover of the show then ends
 *  (#28 §3.2). The app only compares it. */
export const monitoringId = (a: { effective_monitoring: number; monitoring_id: string | null }) =>
  (a.effective_monitoring === 1 && a.monitoring_id !== null ? { monitoringId: a.monitoring_id.slice(0, 12) } : {});

interface InstallationRow {
  status: string;
  class: string | null;
  current_revision: number;
  country: string | null;
  provisional_expires_at: number | null;
  rotation_required_at: number | null;
  effective_plan: string | null;
  plan_reason: string | null;
  evidence_revision: number;
  token_hash: string | null;
  token_version: string | null;
  disabled_version: string | null;
  authorization_status: string | null;
  registration_id: string | null;
  failing_registration_id: string | null;
  admitted_today: number | null;
}

export async function handleCurrent(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const db = rc.env.DB;
  const now = rc.now;
  const row = await db.prepare(
    `SELECT i.status, i.class, i.current_revision, i.country, i.provisional_expires_at, i.rotation_required_at,
            i.effective_plan, i.plan_reason, i.evidence_revision,
            t.token_hash, t.token_version, t.disabled_version, t.authorization_status, t.registration_id, t.failing_registration_id,
            (SELECT count FROM counters WHERE name = 'admit:' || i.id
               AND window_start = (${NOW_MS} / ${DAY_MS}) * ${DAY_MS}) AS admitted_today
       FROM installations i LEFT JOIN apns_tokens t ON t.installation_id = i.id WHERE i.id = ?`,
  ).bind(auth.installationId).first<InstallationRow>();
  if (!row) return json(401, { error: "unauthenticated" });
  const { result } = await computePlan(db, auth.installationId, now, rc.flags.restoreRefreshUntil);
  const plus = result.plan === "plus";

  const { results: associations } = await db.prepare(
    `SELECT a.show_id, a.state, a.added_at, a.effective_monitoring, a.monitoring_id, s.validation, s.admitted_at,
            p.show_id IS NOT NULL AS has_snapshot, p.last_validated_at
       FROM watchlist_associations a LEFT JOIN shows s ON s.id = a.show_id
       LEFT JOIN provider_snapshots p ON p.show_id = a.show_id AND p.provider = 'tvmaze' AND p.scope = ''
      WHERE a.installation_id = ? ORDER BY a.sort_order, a.show_id`,
  ).bind(auth.installationId).all<{
    show_id: number; state: string; added_at: number; effective_monitoring: number; monitoring_id: string | null;
    validation: string | null; admitted_at: number | null; has_snapshot: number;
    last_validated_at: number | null;
  }>();
  const provisionalExpired = row.status === "provisional" && (row.provisional_expires_at ?? 0) <= now;
  const switchedOff = row.status === "provisional" && !rc.flags.provisionalEnabled;
  const eligible = new Set(eligibleShows(associations, plus));
  const quotaUsed = (row.admitted_today ?? 0) >= ADMISSIONS_PER_INSTALLATION_DAILY;
  const shows = associations.map((a) => {
    let serverMonitoring: string;
    if (a.state === "paused") serverMonitoring = "paused";
    else if (provisionalExpired) serverMonitoring = "provisional_expired";
    else if (switchedOff) serverMonitoring = "suspended_by_switch";
    else if (!eligible.has(a.show_id)) serverMonitoring = result.reason === "displaced" ? "displaced" : "paused_by_plan";
    else if (a.validation === "invalid") serverMonitoring = "invalid_show";
    else if (a.admitted_at === null) serverMonitoring = quotaUsed ? "deferred_quota" : "pending_validation";
    else if (!a.has_snapshot) serverMonitoring = "baseline_pending";
    else if (!rc.flags.tvmazeEnabled || (a.last_validated_at ?? 0) < now - STALE_MS) serverMonitoring = "provider_stale";
    else serverMonitoring = a.effective_monitoring === 1 ? "active" : "pending_validation";
    return { tvmazeId: a.show_id, serverMonitoring, ...monitoringId(a) };
  });

  const tokenState = row.token_hash === null ? "none"
    : row.disabled_version !== null && row.disabled_version === row.token_version ? "disabled"
    : ["denied", "notDetermined"].includes(row.authorization_status ?? "") ? "not_authorized" : "usable";
  // False whenever our pushes wouldn't arrive, so the app keeps its local alerts
  // (#27 §2.3, §3.6).
  const serverPushEnabled = rc.flags.pushEnabled && inRollout(auth.installationId, rc.flags.pushRolloutPercent) &&
    tokenState === "usable" && row.failing_registration_id !== row.registration_id;
  const attention: string[] = [];
  if (row.rotation_required_at !== null) attention.push("rotation_required");
  if (row.status === "provisional") attention.push("upgrade_available");
  if (tokenState !== "usable") attention.push("token_missing");

  // request.cf.country is a hint only: never stored or logged (#18).
  const cfCountry = (rc.request as Request & { cf?: { country?: unknown } }).cf?.country;
  const countryHint = typeof cfCountry === "string" && /^[A-Z]{2}$/.test(cfCountry) && cfCountry !== "XX" &&
    cfCountry !== "T1" && cfCountry !== row.country ? cfCountry : undefined;

  // A changed plan marks the projection due (§8).
  if (row.effective_plan !== result.plan || row.plan_reason !== result.reason) {
    rc.waitUntil(guardedBatch(db, rc.ctx, (g) => [db.prepare(
      `UPDATE installations SET projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS} WHERE id = ? AND ${g.where}`,
    ).bind(auth.installationId)]).catch(() => undefined));
  }

  return json(200, {
    installationId: auth.installationId,
    status: row.status,
    class: row.class,
    effectivePlan: result.plan,
    planReason: result.reason,
    watchlistRevision: row.current_revision,
    evidenceRevision: row.evidence_revision,
    country: row.country,
    serverPushEnabled,
    readiness: {
      revision: row.current_revision,
      evaluatedAt: new Date(now).toISOString(),
      validUntil: new Date(readinessValidUntil(now, result.validUntil, row.status === "provisional" ? row.provisional_expires_at : null)).toISOString(),
    },
    provisionalExpiresAt: row.provisional_expires_at !== null ? new Date(row.provisional_expires_at).toISOString() : null,
    attention,
    apnsToken: { state: tokenState, fingerprint: row.token_hash ? row.token_hash.slice(0, 8) : null },
    ...(countryHint ? { countryHint } : {}),
    shows,
  });
}
