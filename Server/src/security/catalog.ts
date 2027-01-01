// The security-operation catalog (Phase 2 §4.1). Every journaled action is
// defined once and used by the live path, owner requests (§3.7) and replay
// (§4.3): its effect, its missing-row effect (replay only, when the subject
// isn't in the restored DB) and whether it is applied when uncertain.
//
// Rules: idempotent; fail closed when uncertain (tightening applies,
// loosening doesn't); monitoring off in the same batch; every effect records
// itself; the payload carries what replay needs.

import { NOW_MS } from "../db/sql";
import { inRolloutSql } from "../demand";
import { mergeStatements, type FactSet } from "../entitlements/facts";
import { MOTN_ACTIONS } from "../motn/actions";
import { selfRecord } from "./self-record";
import {
  bumpProjection, deleteInstallationRows, displaceLinks, endPending, monitoringOff, RANDOM_TOKEN,
} from "./sql";

export interface EffectContext {
  db: D1Database;
  /** Condition every statement must include (guard, or guard + receipt). */
  where: string;
  opId: string;
  subject: string;
  backend: string;
  mode: "live" | "replay";
  /** Replay only: the journal row's outcome detail (H3); null when unknown,
   *  for example an uncertain row or one finalized without it. */
  detail?: string | null;
}

export type Payload = Record<string, unknown>;

export interface ActionDef {
  /** Applied when the operation's outcome is uncertain? (fail closed) */
  applyWhenUncertain(payload: Payload): boolean;
  effect(c: EffectContext, payload: Payload): D1PreparedStatement[];
  /** Replay only: runs before `effect`, each statement conditioned on the
   *  subject row being absent. */
  missingRow?(c: EffectContext, payload: Payload): D1PreparedStatement[];
}

const s = (p: Payload, k: string): string => {
  const v = p[k];
  if (typeof v !== "string" || v.length === 0) throw new Error(`payload.${k} missing`);
  return v;
};
const n = (p: Payload, k: string): number => {
  const v = p[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`payload.${k} missing`);
  return v;
};

/** Stub or tombstone for an installation the restore removed (§4.1). */
function stubInstallation(c: EffectContext, p: Payload, status: string, verifier: string | null) {
  const id = s(p, "installationId");
  return c.db.prepare(
    `INSERT INTO installations (id, status, environment, credential_verifier, credential_generation,
       created_at, last_contact_at, deleted_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ${NOW_MS}, ${NOW_MS}, CASE WHEN ?2 = 'deleted' THEN ${NOW_MS} END
      WHERE ${c.where} AND NOT EXISTS (SELECT 1 FROM installations WHERE id = ?1)`,
  ).bind(id, status, c.backend, verifier, typeof p.generation === "number" ? p.generation : 1);
}

function deletion(c: EffectContext, p: Payload, keepVerifier: boolean): D1PreparedStatement[] {
  const id = s(p, "installationId");
  return [
    ...deleteInstallationRows(c.db, c.where, id),
    c.db.prepare(
      `UPDATE installations SET status = 'deleted', deleted_at = COALESCE(deleted_at, ${NOW_MS}),
              credential_verifier = ${keepVerifier ? "COALESCE(?2, credential_verifier)" : "NULL"},
              pending_verifier = NULL, pending_verifier_expires_at = NULL, key_id = NULL, public_key = NULL,
              receipt = NULL, app_transaction_id = NULL, country = NULL, effective_plan = NULL, plan_reason = NULL,
              projection_due_at = NULL, readiness_push_due_at = NULL, snapshot_hash = NULL, pending_snapshot = NULL,
              provisional_idempotency_key = NULL, challenge_id = NULL
        WHERE id = ?1 AND ${c.where}`,
    // The verifier at deletion time: after a restore to before a rotation the
    // device's current secret still gets 410, not 401 (review L2).
    ).bind(...(keepVerifier ? [id, typeof p.verifier === "string" ? p.verifier : null] : [id])),
    ...selfRecord(c.db, c.where, c.subject, c.opId, id),
  ];
}

/** Keys the owner may set with config-set; runbook-managed keys excluded (§3.7). */
export const CONFIG_KEYS = new Set([
  "registration_enabled", "provisional_enabled", "push_enabled", "push_rollout_percent",
  "motn_enabled", "tvmaze_enabled", "dispatch_enabled", "min_bundle_version", "motn_cycle_anchor_day",
  "provisional_cap", "apple_status_hourly", "apple_history_hourly", "verifications_hourly",
  "new_show_daily", "authenticated_hourly", "legacy_attestation_enabled",
  "token_disabling_enabled", "push_daily_limit", "reminder_enabled", "reminder_lead_days", "reminder_gap_days",
]);
export const SWITCHES = new Set(["registration_enabled", "provisional_enabled", "push_enabled", "motn_enabled", "tvmaze_enabled", "dispatch_enabled",
  // Controls new registrations and upgrades only; existing legacy installations
  // keep their credentials and are suspended through owner requests if needed.
  "legacy_attestation_enabled",
  // The sender turns this off when too many tokens fail; only the owner turns it on (#27 §3.6).
  "token_disabling_enabled", "reminder_enabled"]);
const CAPS = new Set(["push_rollout_percent", "provisional_cap", "apple_status_hourly", "apple_history_hourly",
  "verifications_hourly", "new_show_daily", "authenticated_hourly", "push_daily_limit"]);

function versionCompare(a: string, b: string): number {
  const x = a.split(".").map((v) => Number.parseInt(v, 10) || 0);
  const y = b.split(".").map((v) => Number.parseInt(v, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Does setting `key` from `previous` to `value` tighten access? (§4.1) */
export function configTightens(key: string, previous: string | null, value: string): boolean {
  if (SWITCHES.has(key)) return value === "0" && previous !== "0";
  if (key === "min_bundle_version") return versionCompare(value, previous ?? "0") > 0;
  if (CAPS.has(key)) return Number(value) < Number(previous ?? Infinity);
  return false;
}

export const CATALOG: Record<string, ActionDef> = {
  deleted: {
    applyWhenUncertain: () => true,
    effect: (c, p) => deletion(c, p, true),
    missingRow: (c, p) => [stubInstallation(c, p, "deleted", s(p, "verifier"))],
  },
  purged: {
    applyWhenUncertain: () => false,
    effect: (c, p) => deletion(c, p, false),
  },
  credential_rotated: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const id = s(p, "installationId");
      const gen = n(p, "generation");
      // Live promotion runs in auth.ts; here only replay: a restored row that
      // predates the rotation is reset, so neither secret works (P2-5).
      const behind = `id = ?1 AND credential_generation < ?2 AND status <> 'deleted'`;
      const behindNow = `EXISTS (SELECT 1 FROM installations WHERE ${behind.replace("?1", "?3").replace("?2", "?4")})`;
      return [
        // Sharers first, while this installation's links are still effective.
        c.db.prepare(
          `UPDATE installations SET projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
            WHERE id IN (SELECT l2.installation_id FROM entitlement_links l1
                           JOIN entitlement_links l2 ON l2.entitlement_kind = l1.entitlement_kind
                            AND l2.entitlement_id = l1.entitlement_id AND l2.installation_id <> l1.installation_id
                          WHERE l1.installation_id = ?3 AND l1.state = 'effective')
              AND status <> 'deleted' AND ${behindNow} AND ${c.where}`,
        ).bind(null, null, id, gen),
        ...displaceLinksIf(c, id, behindNow, gen),
        c.db.prepare(
          `UPDATE watchlist_associations SET needs_fresh_state = 1, effective_monitoring = 0, monitored_since = NULL
            WHERE installation_id = ?1 AND effective_monitoring = 1
              AND EXISTS (SELECT 1 FROM installations WHERE ${behind}) AND ${c.where}`,
        ).bind(id, gen),
        c.db.prepare(
          `UPDATE installations SET status = 'reset', credential_generation = MAX(credential_generation, ?2),
                  pending_verifier = NULL, pending_verifier_expires_at = NULL,
                  projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}, readiness_push_due_at = ${NOW_MS}
            WHERE ${behind} AND ${c.where}`,
        ).bind(id, gen),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
  },
  reset: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const id = s(p, "installationId");
      return [
        ...monitoringOff(c.db, c.where, id),
        ...displaceLinks(c.db, c.where, id),
        c.db.prepare(
          `UPDATE installations SET status = 'reset', credential_generation = MAX(credential_generation, ?2),
                  pending_verifier = NULL, pending_verifier_expires_at = NULL
            WHERE id = ?1 AND status <> 'deleted' AND ${c.where}`,
        ).bind(id, n(p, "generation")),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
    missingRow: (c, p) => [stubInstallation(c, p, "reset", s(p, "verifier"))],
  },
  suspended: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const id = s(p, "installationId");
      return [
        ...monitoringOff(c.db, c.where, id),
        ...displaceLinks(c.db, c.where, id),
        c.db.prepare(
          `UPDATE installations SET status = 'suspended' WHERE id = ? AND status <> 'deleted' AND ${c.where}`,
        ).bind(id),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
    missingRow: (c, p) => [stubInstallation(c, p, "suspended", s(p, "verifier"))],
  },
  unsuspended: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const id = s(p, "installationId");
      const prior = s(p, "priorStatus");
      if (prior !== "active" && prior !== "provisional") throw new Error("priorStatus must be active or provisional");
      return [
        c.db.prepare(
          `UPDATE installations SET status = ?2, projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
            WHERE id = ?1 AND status = 'suspended' AND ${c.where}`,
        ).bind(id, prior),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
  },
  rotation_required: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const id = s(p, "installationId");
      return [
        c.db.prepare(
          `UPDATE installations SET rotation_required_at = COALESCE(rotation_required_at, ${NOW_MS})
            WHERE id = ? AND status <> 'deleted' AND ${c.where}`,
        ).bind(id),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
  },
  config_set: {
    applyWhenUncertain: (p) => configTightens(s(p, "key"), typeof p.previous === "string" ? p.previous : null, s(p, "value")),
    effect(c, p) {
      const key = s(p, "key");
      const value = s(p, "value");
      if (!CONFIG_KEYS.has(key)) throw new Error("config key not allowed");
      const out = [
        ...pushEffects(c, key, value), // these compare with the old value
        c.db.prepare(
          `INSERT INTO config (key, value) SELECT ?1, ?2 WHERE ${c.where}
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        ).bind(key, value),
        c.db.prepare(
          `INSERT INTO config_ops (op_id, key, value, at) SELECT ?1, ?2, ?3, ${NOW_MS} WHERE ${c.where}
           ON CONFLICT (op_id) DO UPDATE SET at = excluded.at`,
        ).bind(c.opId, key, value),
        ...selfRecord(c.db, c.where, c.subject, c.opId),
      ];
      if (key === "motn_enabled" && value === "1") {
        // Switching on is how the owner clears a stop (#26 §4.6).
        out.push(c.db.prepare(
          `UPDATE provider_state SET stopped_reason = NULL, stopped_at = NULL, bad_headers = 0, resumed_at = ${NOW_MS}
            WHERE provider = 'motn' AND ${c.where}`,
        ), c.db.prepare(
          `UPDATE alerts SET state = 'resolved', resolved_at = ${NOW_MS} WHERE state = 'open' AND key GLOB 'motn_stopped:*' AND ${c.where}`,
        ));
      }
      if (key === "provisional_enabled") {
        out.push(bumpProjection(c.db, c.where, `SELECT id FROM installations WHERE status = 'provisional'`));
      }
      return out;
    },
    missingRow: () => [], // the upsert inserts the key
  },
  complimentary_approved: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const claim = s(p, "claimId");
      const atid = s(p, "appTransactionId");
      const approved = `EXISTS (SELECT 1 FROM complimentary_claims WHERE id = ?1 AND status = 'approved' AND revoked_at IS NULL)`;
      return [
        c.db.prepare(
          `UPDATE complimentary_claims SET status = 'approved', decided_at = COALESCE(decided_at, ${NOW_MS}), decided_by_op = ?2
            WHERE id = ?1 AND status IN ('pending','approved') AND revoked_at IS NULL AND ${c.where}`,
        ).bind(claim, c.opId),
        // Every live installation of that Apple Account gets a pending link;
        // its projection runs admission (§5.5, §5.9).
        c.db.prepare(
          `INSERT INTO pending_links (entitlement_kind, entitlement_id, installation_id, app_transaction_id, created_at)
           SELECT 'complimentary', ?1, i.id, i.app_transaction_id, ${NOW_MS} FROM installations i
            WHERE i.app_transaction_id = ?2 AND i.status IN ('active','provisional') AND ${approved}
              AND NOT EXISTS (SELECT 1 FROM entitlement_links l WHERE l.entitlement_kind = 'complimentary'
                               AND l.entitlement_id = ?1 AND l.installation_id = i.id) AND ${c.where}
           ON CONFLICT DO NOTHING`,
        ).bind(claim, atid),
        bumpProjection(c.db, c.where, `SELECT id FROM installations WHERE app_transaction_id = ?1`, atid),
        ...selfRecord(c.db, c.where, c.subject, c.opId, { claimId: claim }),
      ];
    },
    missingRow: (c, p) => [recreateClaim(c, p, false)],
  },
  complimentary_rejected: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const claim = s(p, "claimId");
      return [
        c.db.prepare(
          `UPDATE complimentary_claims SET status = 'rejected', decided_at = ${NOW_MS}
            WHERE id = ? AND status = 'pending' AND ${c.where}`,
        ).bind(claim),
        ...selfRecord(c.db, c.where, c.subject, c.opId, { claimId: claim }),
      ];
    },
  },
  complimentary_revoked: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const claim = s(p, "claimId");
      const linked = `SELECT installation_id FROM entitlement_links WHERE entitlement_kind = 'complimentary' AND entitlement_id = ?1
        UNION SELECT installation_id FROM pending_links WHERE entitlement_kind = 'complimentary' AND entitlement_id = ?1`;
      return [
        bumpProjection(c.db, c.where, linked, claim),
        c.db.prepare(`DELETE FROM entitlement_links WHERE entitlement_kind = 'complimentary' AND entitlement_id = ? AND ${c.where}`).bind(claim),
        c.db.prepare(`DELETE FROM pending_links WHERE entitlement_kind = 'complimentary' AND entitlement_id = ? AND ${c.where}`).bind(claim),
        c.db.prepare(
          `UPDATE complimentary_claims SET status = 'rejected', revoked_at = COALESCE(revoked_at, ${NOW_MS}),
                  decided_at = COALESCE(decided_at, ${NOW_MS})
            WHERE id = ? AND ${c.where}`,
        ).bind(claim),
        ...selfRecord(c.db, c.where, c.subject, c.opId, { claimId: claim }),
      ];
    },
    missingRow: (c, p) => [recreateClaim(c, p, true)],
  },
  slot_reassigned: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const kind = s(p, "kind");
      const ent = s(p, "entitlementId");
      const from = s(p, "fromInstallation");
      const to = s(p, "toInstallation");
      const both = `EXISTS (SELECT 1 FROM entitlement_links WHERE entitlement_kind = ?1 AND entitlement_id = ?2 AND installation_id = ?3 AND state = 'effective')
        AND EXISTS (SELECT 1 FROM entitlement_links WHERE entitlement_kind = ?1 AND entitlement_id = ?2 AND installation_id = ?4)
        AND EXISTS (SELECT 1 FROM installations WHERE id = ?4 AND status IN ('active','provisional'))`;
      return [
        bumpProjection(c.db, `${both} AND ${c.where}`, `?3, ?4`, kind, ent, from, to),
        c.db.prepare(
          `UPDATE entitlement_links SET state = CASE installation_id WHEN ?4 THEN 'effective' ELSE 'displaced' END,
                  flagged = CASE installation_id WHEN ?4 THEN 0 ELSE 1 END
            WHERE entitlement_kind = ?1 AND entitlement_id = ?2 AND installation_id IN (?3, ?4) AND ${both} AND ${c.where}`,
        ).bind(kind, ent, from, to),
        ...selfRecord(c.db, c.where, c.subject, c.opId),
      ];
    },
  },
  displacement_reset: {
    applyWhenUncertain: () => false,
    effect: (c, p) => [
      c.db.prepare(
        `DELETE FROM link_displacements WHERE entitlement_kind = ? AND entitlement_id = ? AND ${c.where}`,
      ).bind(s(p, "kind"), s(p, "entitlementId")),
      ...selfRecord(c.db, c.where, c.subject, c.opId),
    ],
  },
  token_disabled: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const id = s(p, "installationId");
      const version = s(p, "tokenVersion");
      // The same token registered again is a new registration, which an older
      // failure must not touch (#27 §3.6).
      const registration = s(p, "registrationId");
      return [
        c.db.prepare(
          `UPDATE apns_tokens SET disabled_version = token_version
            WHERE installation_id = ? AND token_version = ? AND registration_id = ? AND ${c.where}`,
        ).bind(id, version, registration),
        c.db.prepare(
          `UPDATE installations SET token_unusable_since = COALESCE(token_unusable_since, ${NOW_MS})
            WHERE id = ?1 AND EXISTS (SELECT 1 FROM apns_tokens WHERE installation_id = ?1 AND disabled_version = token_version)
              AND ${c.where}`,
        ).bind(id),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
  },
  token_removed: {
    applyWhenUncertain: () => true,
    effect(c, p) {
      const id = s(p, "installationId");
      // Deletes only this hash AND version (R1): a newer token, or a later
      // re-grant of the same token, survives.
      return [
        c.db.prepare(
          `DELETE FROM apns_tokens WHERE installation_id = ? AND token_hash = ? AND token_version = ? AND ${c.where}`,
        ).bind(id, s(p, "tokenHash"), s(p, "tokenVersion")),
        c.db.prepare(
          `UPDATE installations SET token_unusable_since = COALESCE(token_unusable_since, ${NOW_MS}),
                  token_lost_at = CASE WHEN ?2 = 1 THEN ${NOW_MS} ELSE token_lost_at END
            WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM apns_tokens WHERE installation_id = ?1) AND ${c.where}`,
        ).bind(id, p.moved === true ? 1 : 0),
        ...selfRecord(c.db, c.where, c.subject, c.opId, id),
      ];
    },
  },
  apple_fact: {
    applyWhenUncertain: () => true,
    effect: (c, p) => [
      ...mergeStatements(c.db, c.where, p.facts as FactSet, c.mode, { opId: c.opId, detail: c.detail ?? null }),
      ...selfRecord(c.db, c.where, c.subject, c.opId),
    ],
    missingRow: () => [], // the merge upserts the fact rows
  },
  ...MOTN_ACTIONS,
};

/** What the push switches do besides their value (#27 §2.3, §3.6). */
function pushEffects(c: EffectContext, key: string, value: string): D1PreparedStatement[] {
  const readiness = (who: string) => c.db.prepare(
    `UPDATE installations SET readiness_push_due_at = ${NOW_MS}
      WHERE id IN (SELECT installation_id FROM apns_tokens) AND ${who} AND ${c.where}`);
  const now = `(SELECT value FROM config WHERE key = '${key}')`;
  if (key === "push_enabled" && value === "1") {
    return [c.db.prepare(
      `UPDATE config SET value = CAST(${NOW_MS} AS TEXT) WHERE key = 'push_enabled_since' AND COALESCE(${now}, '0') <> '1' AND ${c.where}`)];
  }
  if (key === "push_enabled") return [readiness(`${now} = '1'`), endPending(c.db, c.where, "push_off")];
  if (key === "push_rollout_percent") {
    const percent = Number(value);
    if (!(percent >= 0 && percent <= 100)) throw new Error("push_rollout_percent must be 0 to 100");
    return [readiness(`${inRolloutSql("id")} AND NOT ${inRolloutSql("id", String(percent))}`)];
  }
  if (key === "token_disabling_enabled" && value === "1") {
    return [c.db.prepare(`UPDATE push_state SET recent = '', disabling_stopped_at = NULL WHERE ${c.where}`), c.db.prepare(
      `UPDATE alerts SET state = 'resolved', resolved_at = ${NOW_MS} WHERE state = 'open' AND key = 'push_token_disabling_stopped' AND ${c.where}`)];
  }
  return [];
}

function displaceLinksIf(c: EffectContext, id: string, condition: string, gen: number): D1PreparedStatement[] {
  return [
    c.db.prepare(
      `UPDATE entitlement_links SET state = 'displaced'
        WHERE installation_id = ?3 AND state = 'effective' AND ${condition} AND ${c.where}`,
    ).bind(null, null, id, gen),
  ];
}

function recreateClaim(c: EffectContext, p: Payload, revoked: boolean) {
  return c.db.prepare(
    `INSERT INTO complimentary_claims (id, backend, app_transaction_id, status, claim_code, claimed_at, decided_at, revoked_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, CASE WHEN ?4 = 'rejected' THEN ${NOW_MS} END,
            CASE WHEN ?4 = 'rejected' THEN ${NOW_MS} END WHERE ${c.where}
       AND NOT EXISTS (SELECT 1 FROM complimentary_claims WHERE id = ?1)
     ON CONFLICT DO NOTHING`,
  ).bind(
    s(p, "claimId"), c.backend, s(p, "appTransactionId"), revoked ? "rejected" : "pending",
    s(p, "claimCode"), n(p, "claimedAt"),
  );
}

export function actionDef(action: string): ActionDef {
  const def = CATALOG[action];
  if (!def) throw new Error(`unknown security action ${action}`);
  return def;
}

/** Statements for one operation; replay prepends the missing-row effect. */
export function effectStatements(c: EffectContext, action: string, payload: Payload): D1PreparedStatement[] {
  const def = actionDef(action);
  return [...(c.mode === "replay" && def.missingRow ? def.missingRow(c, payload) : []), ...def.effect(c, payload)];
}
