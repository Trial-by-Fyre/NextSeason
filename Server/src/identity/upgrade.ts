// POST /v1/installations/current/upgrade (spec §2.6, Phase 2 §3.4). Not
// journaled: a restore that loses it returns the installation to provisional,
// and the client upgrades again with a new key (§4.2).

import { NOW_MS } from "../db/sql";
import { base64urlDecode, isUuid, statusError } from "../http/auth";
import { parseJson } from "../http/body";
import { requireAuth, type RequestContext } from "../http/context";
import { ApiError, badRequest, json, unavailable } from "../http/errors";
import { commit, installationGuard } from "../security/live";
import { AttestationInvalid, classify, versionBelow } from "./attest";
import { parseClientData } from "./client-data";
import { effectiveBundleVersion, readByKey } from "./register";
import { reserveVerifications } from "./verifications";

export async function handleUpgrade(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const body = parseJson(rc);
  const keyId = body.keyId;
  if (typeof keyId !== "string" || keyId.length === 0 || keyId.length > 64) throw badRequest("keyId");
  const attestation = typeof body.attestation === "string"
    ? base64urlDecode(body.attestation.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")) : null;
  if (!attestation || attestation.length === 0) throw badRequest("attestation");
  const clientData = parseClientData(body.clientData, rc.env.BACKEND, "upgrade");
  if (!isUuid(clientData.challengeId) || clientData.installationId !== auth.installationId ||
      clientData.credentialVerifier !== auth.verifier) throw badRequest("clientData");

  const existing = await readByKey(rc.env.DB, keyId);
  if (existing) {
    if (existing.id === auth.installationId && existing.status === "active") {
      return json(200, { installationId: existing.id, status: "active", class: existing.class });
    }
    throw new ApiError(409, "key_already_registered");
  }
  if (auth.status !== "provisional") throw new ApiError(409, "already_upgraded");

  const challenge = await rc.env.DB.prepare(
    `SELECT challenge, consumed_at, expires_at, (SELECT value FROM config WHERE key = 'fence') AS fence, ${NOW_MS} AS now
       FROM challenges WHERE id = ? AND purpose = 'upgrade' AND installation_id = ?`,
  ).bind(clientData.challengeId, auth.installationId).first<{
    challenge: ArrayBuffer; consumed_at: number | null; expires_at: number; fence: string; now: number;
  }>();
  if (challenge && challenge.fence !== rc.ctx.fence) throw unavailable();
  if (!challenge || challenge.consumed_at !== null || challenge.expires_at <= challenge.now) {
    throw new ApiError(409, "challenge_restart");
  }
  const presented = base64urlDecode(clientData.challenge);
  const stored = new Uint8Array(challenge.challenge);
  if (!presented || presented.length !== stored.length || !crypto.subtle.timingSafeEqual(presented, stored)) {
    throw new ApiError(409, "challenge_restart");
  }

  await reserveVerifications(rc, 1);
  let verified;
  try {
    verified = await rc.services.attestation.verify(
      { attestation, clientData: new TextEncoder().encode(body.clientData as string), keyId }, Date.now(),
    );
  } catch (error) {
    if (!(error instanceof AttestationInvalid)) throw error;
    throw new ApiError(400, "attestation_invalid");
  }
  if (verified.legacy && !rc.flags.legacyAttestationEnabled) throw new ApiError(400, "attestation_invalid");
  const cls = classify(rc.env.BACKEND, verified.validationCategory);
  if (verified.keyId !== keyId) throw new ApiError(403, "environment_mismatch");
  if (!cls || cls === "sandbox_store_build" && rc.env.BACKEND !== "beta") throw new ApiError(403, "environment_mismatch");
  if (versionBelow(effectiveBundleVersion(rc, verified), rc.flags.minBundleVersion)) throw new ApiError(426, "app_version_unsupported");

  try {
    const results = await commit(rc, (g) => [
      rc.env.DB.prepare(
        `UPDATE challenges SET consumed_at = ${NOW_MS}, consumed_by = ?2
          WHERE id = ?1 AND installation_id = ?3 AND consumed_at IS NULL AND expires_at > ${NOW_MS} AND ${g.where}`,
      ).bind(clientData.challengeId, g.id, auth.installationId),
      rc.env.DB.prepare(
        `UPDATE installations SET status = 'active', class = ?2, attestation_state = '${verified.legacy ? "verified_legacy" : "verified"}', key_id = ?3,
                public_key = ?4, receipt = ?5, validation_category = ?6, bundle_version = ?7,
                provisional_expires_at = NULL, projection_token = lower(hex(randomblob(16))), projection_due_at = ${NOW_MS}
          WHERE id = ?1 AND status = 'provisional'
            AND EXISTS (SELECT 1 FROM challenges WHERE id = ?8 AND consumed_by = ?9) AND ${g.where}`,
      ).bind(auth.installationId, cls, keyId, new TextEncoder().encode(verified.publicKey), verified.receipt,
        verified.validationCategory, verified.bundleVersion, clientData.challengeId, g.id),
    ], installationGuard(rc, { statuses: ["provisional"] }));
    if ((results[1]?.meta.changes ?? 0) > 0) {
      return json(200, { installationId: auth.installationId, status: "active", class: cls });
    }
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) {
      // UNIQUE(key_id) raced: fall through to the re-read.
      if (error instanceof ApiError) throw error;
    }
  }
  const row = await rc.env.DB.prepare(`SELECT status, key_id, class FROM installations WHERE id = ?`)
    .bind(auth.installationId).first<{ status: string; key_id: string | null; class: string | null }>();
  if (row?.status === "active" && row.key_id === keyId) {
    return json(200, { installationId: auth.installationId, status: "active", class: row.class });
  }
  if (row?.status === "active") throw new ApiError(409, "already_upgraded");
  if (row && statusError(row.status)) throw statusError(row.status)!;
  throw new ApiError(409, "challenge_restart");
}
