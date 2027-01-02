// POST /v1/entitlements/complimentary-claim (spec §4.5, Phase 2 §5.9). The
// claim row is keyed by app_transaction_id and safe to upsert in any order;
// linking this installation uses the evidence_revision guard (F5).

import { NOW_MS, newId } from "../db/sql";
import { sha256Hex } from "../http/auth";
import { parseJson } from "../http/body";
import { requireAuth, type RequestContext } from "../http/context";
import { ApiError, badRequest, json } from "../http/errors";
import { reserveVerifications } from "../identity/verifications";
import { commit } from "../security/live";
import { DAY_MS, RANDOM_TOKEN } from "../security/sql";
import { parseRevision, revisionGuardedCommit, verifyAppTransaction } from "./evidence";
import { admissionStatements } from "./links";

const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/; // Crockford base32
export const RESUBMIT_AFTER_REJECTION_MS = 7 * DAY_MS;

interface ClaimRow {
  id: string;
  status: string;
  decided_at: number | null;
  revoked_at: number | null;
}

export async function handleClaim(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const body = parseJson(rc);
  const revision = parseRevision(body.evidenceRevision);
  const code = body.claimCode;
  if (typeof code !== "string" || !CODE.test(code)) throw badRequest("claimCode");
  await reserveVerifications(rc, 1);
  const app = await verifyAppTransaction(rc, body.appTransactionJWS);
  const db = rc.env.DB;
  const atid = app.appTransactionId;

  const existing = await db.prepare(
    `SELECT id, status, decided_at, revoked_at FROM complimentary_claims WHERE backend = ? AND app_transaction_id = ?`,
  ).bind(rc.env.BACKEND, atid).first<ClaimRow>();
  if (existing?.revoked_at !== null && existing?.revoked_at !== undefined) throw new ApiError(403, "claim_revoked");
  if (existing?.status === "rejected" && (existing.decided_at ?? 0) > rc.now - RESUBMIT_AFTER_REJECTION_MS) {
    throw new ApiError(409, "claim_rejected", {
      retryAfter: Math.ceil(((existing.decided_at ?? 0) + RESUBMIT_AFTER_REJECTION_MS - rc.now) / 1000),
    });
  }
  // Upsert the claim (never overwrites or downgrades an approval).
  await commit(rc, (g) => [
    db.prepare(
      `INSERT INTO complimentary_claims (id, backend, app_transaction_id, status, claim_code, claimed_at, installation_id)
       SELECT ?1, ?2, ?3, 'pending', ?4, ${NOW_MS}, ?5 WHERE ${g.where}
       ON CONFLICT (backend, app_transaction_id) DO UPDATE SET
         claim_code = excluded.claim_code, claimed_at = excluded.claimed_at, installation_id = excluded.installation_id,
         status = CASE WHEN complimentary_claims.status IN ('rejected','expired') THEN 'pending' ELSE complimentary_claims.status END,
         decided_at = CASE WHEN complimentary_claims.status IN ('rejected','expired') THEN NULL ELSE complimentary_claims.decided_at END
       WHERE complimentary_claims.revoked_at IS NULL AND complimentary_claims.status <> 'approved'
         AND (complimentary_claims.status <> 'rejected' OR complimentary_claims.decided_at <= ${NOW_MS} - ?6)`,
    ).bind(newId(), rc.env.BACKEND, atid, code, auth.installationId, RESUBMIT_AFTER_REJECTION_MS),
  ]);
  const claim = await db.prepare(
    `SELECT id, status, decided_at, revoked_at FROM complimentary_claims WHERE backend = ? AND app_transaction_id = ?`,
  ).bind(rc.env.BACKEND, atid).first<ClaimRow>();
  if (!claim) throw new ApiError(503, "temporarily_unavailable", { retryAfter: 5 });

  // Record the Apple Account (never replace a different one here: only a
  // complete evidence submission changes accounts) and link if approved.
  // Both decide on the account as it is inside this batch (H2): the admission
  // statements link only while the installation's account is this one.
  const requestHash = await sha256Hex(rc.bodyText ?? "");
  await revisionGuardedCommit(rc, revision, requestHash, (where) => [
    db.prepare(`UPDATE installations SET app_transaction_id = ?, projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
                 WHERE id = ? AND app_transaction_id IS NULL AND ${where}`)
      .bind(atid, auth.installationId),
    ...(claim.status === "approved" ? admissionStatements(db, where, {
      kind: "complimentary", entitlementId: claim.id, installationId: auth.installationId, appTransactionId: atid,
    }) : []),
  ]);
  return json(200, { claimStatus: claim.status });
}
