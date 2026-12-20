// Contact tracking and provisional renewal (Phase 2 §2.4, §3.3). After the
// response; one installation-guarded batch only when the stored contact is
// over an hour old or an attestation attempt is reported. Failures are
// ignored; the next request retries.

import { guardedBatch } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import { LIVE_STATUSES } from "../http/auth";
import type { RequestContext } from "../http/context";
import { log } from "../log";
import { DAY_MS, RANDOM_TOKEN } from "../security/sql";
import { PROVISIONAL_TTL_MS } from "./provisional";

const CONTACT_INTERVAL_MS = 60 * 60 * 1000;
const REASONS = new Set(["unsupported", "server_unavailable", "throttled", "invalid_input", "other"]);

export async function contactUpdate(rc: RequestContext): Promise<void> {
  const auth = rc.auth;
  if (!auth) return;
  const attempt = rc.request.headers.get("x-attest-attempt");
  const renew = attempt !== null && auth.status === "provisional";
  if (!renew && rc.now - auth.lastContactAt < CONTACT_INTERVAL_MS) return;
  const reason = attempt && REASONS.has(attempt) ? attempt : "other";
  const db = rc.env.DB;
  const outcome = await guardedBatch(db, rc.ctx, (g) => [
    db.prepare(`UPDATE installations SET last_contact_at = ${NOW_MS} WHERE id = ? AND ${g.where}`).bind(auth.installationId),
    ...(renew ? [db.prepare(
      // Renewal needs real use (a usable token, or an accepted non-empty
      // Watchlist), at most once a day; an expired installation also needs
      // room under the cap (spec §2.5).
      `UPDATE installations SET provisional_expires_at = ${NOW_MS} + ?2, provisional_renewed_at = ${NOW_MS},
              provisional_reasons_json = json_set(COALESCE(provisional_reasons_json, '{}'), '$.' || ?3,
                COALESCE(json_extract(provisional_reasons_json, '$.' || ?3), 0) + 1),
              projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
        WHERE id = ?1 AND status = 'provisional' AND COALESCE(provisional_renewed_at, 0) < ${NOW_MS} - ?4
          AND (EXISTS (SELECT 1 FROM apns_tokens WHERE installation_id = ?1
                        AND (disabled_version IS NULL OR disabled_version <> token_version))
               OR (current_revision > 0 AND EXISTS (SELECT 1 FROM watchlist_associations WHERE installation_id = ?1)))
          AND (provisional_expires_at > ${NOW_MS}
               OR (SELECT COUNT(*) FROM installations WHERE status = 'provisional' AND provisional_expires_at > ${NOW_MS}) < ?5)
          AND ${g.where}`,
    ).bind(auth.installationId, PROVISIONAL_TTL_MS, reason, DAY_MS, rc.flags.provisionalCap)] : []),
  ], { installation: { id: auth.installationId, generation: auth.generation, allowedStatuses: LIVE_STATUSES } });
  if (!outcome.ok) log("contact_skipped", { reason: outcome.reason });
}
