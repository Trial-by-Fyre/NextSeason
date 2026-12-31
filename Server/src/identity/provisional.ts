// POST /v1/installations/provisional (spec §2.5, Phase 2 §3.3). Reasons are
// recorded for the operator report and grant nothing. Not journaled (§4.2).

import { NOW_MS, newId } from "../db/sql";
import { isUuid, isVerifier, statusError } from "../http/auth";
import { parseJson } from "../http/body";
import type { RequestContext } from "../http/context";
import { ApiError, badRequest, json } from "../http/errors";
import { commit } from "../security/live";
import { DAY_MS } from "../security/sql";

export const PROVISIONAL_TTL_MS = 30 * DAY_MS;
const REASONS = new Set(["unsupported", "server_unavailable", "throttled", "invalid_input", "other"]);

export async function handleProvisional(rc: RequestContext): Promise<Response> {
  if (rc.env.BACKEND === "dev") throw new ApiError(403, "environment_mismatch"); // spec §1.4
  const body = parseJson(rc);
  const { credentialVerifier, idempotencyKey, reason } = body;
  if (!isVerifier(credentialVerifier) || !isUuid(idempotencyKey)) throw badRequest();
  const reasonKey = typeof reason === "string" && REASONS.has(reason) ? reason : "other";

  const repeat = async () => {
    const row = await rc.env.DB.prepare(
      `SELECT id, status, credential_verifier, provisional_expires_at FROM installations
        WHERE provisional_idempotency_key = ? AND provisional_idem_expires_at > ${NOW_MS}`,
    ).bind(idempotencyKey).first<{ id: string; status: string; credential_verifier: string | null; provisional_expires_at: number | null }>();
    if (!row) return null;
    if (row.credential_verifier !== credentialVerifier) throw badRequest("idempotencyKey");
    const error = statusError(row.status);
    if (error) throw error;
    return json(200, {
      installationId: row.id, status: row.status, class: row.status === "provisional" ? "provisional" : undefined,
      provisionalExpiresAt: row.provisional_expires_at ? new Date(row.provisional_expires_at).toISOString() : null,
    });
  };
  const earlier = await repeat();
  if (earlier) return earlier;

  const id = newId();
  const results = await commit(rc, (g) => [
    rc.env.DB.prepare(
      `INSERT INTO installations (id, status, class, environment, credential_verifier, credential_generation,
         provisional_expires_at, provisional_renewed_at, provisional_idempotency_key, provisional_idem_expires_at,
         provisional_reasons_json, created_at, last_contact_at, projection_token, projection_due_at)
       SELECT ?1, 'provisional', 'provisional', ?2, ?3, 1, ${NOW_MS} + ?4, ${NOW_MS}, ?5, ${NOW_MS} + ?6,
              json_object(?7, 1), ${NOW_MS}, ${NOW_MS}, lower(hex(randomblob(16))), ${NOW_MS}
        WHERE (SELECT COUNT(*) FROM installations WHERE status = 'provisional'
                 AND provisional_expires_at > ${NOW_MS}) < ?8
          AND NOT EXISTS (SELECT 1 FROM installations WHERE provisional_idempotency_key = ?5
                            AND provisional_idem_expires_at > ${NOW_MS})
          AND ${g.where}`,
    ).bind(id, rc.env.BACKEND, credentialVerifier, PROVISIONAL_TTL_MS, idempotencyKey, DAY_MS, reasonKey,
      rc.flags.provisionalCap),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) {
    const again = await repeat();
    if (again) return again;
    throw new ApiError(503, "provisional_unavailable", { retryAfter: 3600 });
  }
  return json(201, {
    installationId: id, status: "provisional", class: "provisional", serverTime: new Date().toISOString(),
    provisionalExpiresAt: new Date(rc.now + PROVISIONAL_TTL_MS).toISOString(),
  });
}
