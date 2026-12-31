// POST /v1/installations: attested registration (spec §2.4, Phase 2 §3.2).
// Not journaled (§4.2): a restore that loses it makes the client re-register.

import { NOW_MS, newId } from "../db/sql";
import { base64urlDecode, isUuid, isVerifier, statusError } from "../http/auth";
import { parseJson } from "../http/body";
import type { RequestContext } from "../http/context";
import { ApiError, badRequest, guardError, json, unavailable } from "../http/errors";
import { guardedBatch } from "../db/guarded";
import { AttestationInvalid, classify, reportedBundleVersion, versionBelow } from "./attest";
import { parseClientData } from "./client-data";
import { reserveVerifications } from "./verifications";

interface ExistingKeyRow {
  id: string;
  status: string;
  credential_verifier: string | null;
  challenge_id: string | null;
  class: string | null;
}

export async function readByKey(db: D1Database, keyId: string) {
  return db.prepare(
    `SELECT id, status, credential_verifier, challenge_id, class FROM installations WHERE key_id = ?`,
  ).bind(keyId).first<ExistingKeyRow>();
}

/** Step 3: replay by key, before any challenge read. Never reactivates. */
function replayAnswer(row: ExistingKeyRow, verifier: string, challengeId: string): Response {
  if (row.credential_verifier === verifier && row.challenge_id === challengeId) {
    const error = statusError(row.status);
    if (error) throw error;
    return json(200, { installationId: row.id, status: row.status, class: row.class });
  }
  throw new ApiError(409, "key_already_registered");
}

export async function handleRegister(rc: RequestContext): Promise<Response> {
  const body = parseJson(rc);
  const keyId = body.keyId;
  if (typeof keyId !== "string" || keyId.length === 0 || keyId.length > 64 || !/^[A-Za-z0-9+/=]+$/.test(keyId)) {
    throw badRequest("keyId");
  }
  const attestation = typeof body.attestation === "string" ? base64urlDecode(body.attestation.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")) : null;
  if (!attestation || attestation.length === 0 || attestation.length > 12 * 1024) throw badRequest("attestation");
  const clientData = parseClientData(body.clientData, rc.env.BACKEND, "register");
  if (!isUuid(clientData.challengeId) || !isVerifier(clientData.credentialVerifier)) throw badRequest("clientData");

  const existing = await readByKey(rc.env.DB, keyId);
  if (existing) return replayAnswer(existing, clientData.credentialVerifier, clientData.challengeId);

  // Step 4: the challenge, with the fence (F2).
  const challenge = await rc.env.DB.prepare(
    `SELECT challenge, consumed_at, expires_at, (SELECT value FROM config WHERE key = 'fence') AS fence,
            ${NOW_MS} AS now
       FROM challenges WHERE id = ? AND purpose = 'register' AND environment = ?`,
  ).bind(clientData.challengeId, rc.env.BACKEND).first<{
    challenge: ArrayBuffer; consumed_at: number | null; expires_at: number; fence: string; now: number;
  }>();
  if (challenge && challenge.fence !== rc.ctx.fence) throw unavailable();
  if (!challenge || challenge.consumed_at !== null || challenge.expires_at <= challenge.now) {
    throw new ApiError(409, "challenge_restart");
  }
  const stored = new Uint8Array(challenge.challenge);
  const presented = base64urlDecode(clientData.challenge);
  if (!presented || presented.length !== stored.length || !crypto.subtle.timingSafeEqual(presented, stored)) {
    throw new ApiError(409, "challenge_restart");
  }

  // Step 5: verify, within the verification budget (F12).
  await reserveVerifications(rc, 1);
  let verified;
  try {
    verified = await rc.services.attestation.verify(
      { attestation, clientData: new TextEncoder().encode(body.clientData as string), keyId }, Date.now(),
    );
  } catch (error) {
    if (!(error instanceof AttestationInvalid)) throw error;
    await consumeChallenge(rc, clientData.challengeId);
    throw new ApiError(400, "attestation_invalid");
  }
  if (verified.legacy && !rc.flags.legacyAttestationEnabled) {
    await consumeChallenge(rc, clientData.challengeId);
    throw new ApiError(400, "attestation_invalid");
  }
  const cls = classify(rc.env.BACKEND, verified.validationCategory);
  if (!cls || verified.keyId !== keyId) {
    await consumeChallenge(rc, clientData.challengeId);
    throw new ApiError(403, "environment_mismatch");
  }
  if (versionBelow(effectiveBundleVersion(rc, verified), rc.flags.minBundleVersion)) {
    await consumeChallenge(rc, clientData.challengeId);
    throw new ApiError(426, "app_version_unsupported");
  }

  // Step 6: consume and insert in one guarded batch.
  const installationId = newId();
  let outcome;
  try {
    outcome = await guardedBatch(rc.env.DB, rc.ctx, (g) => [
      rc.env.DB.prepare(
        `UPDATE challenges SET consumed_at = ${NOW_MS}, consumed_by = ?2
          WHERE id = ?1 AND consumed_at IS NULL AND expires_at > ${NOW_MS} AND ${g.where}`,
      ).bind(clientData.challengeId, g.id),
      rc.env.DB.prepare(
        `INSERT INTO installations (id, status, class, attestation_state, environment, challenge_id, key_id,
           public_key, receipt, validation_category, bundle_version, credential_verifier, credential_generation,
           created_at, last_contact_at, projection_token, projection_due_at)
         SELECT ?1, 'active', ?2, '${verified.legacy ? "verified_legacy" : "verified"}', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ${NOW_MS}, ${NOW_MS},
                lower(hex(randomblob(16))), ${NOW_MS}
          WHERE EXISTS (SELECT 1 FROM challenges WHERE id = ?4 AND consumed_by = ?11) AND ${g.where}`,
      ).bind(
        installationId, cls, rc.env.BACKEND, clientData.challengeId, keyId,
        new TextEncoder().encode(verified.publicKey), verified.receipt, verified.validationCategory,
        verified.bundleVersion, clientData.credentialVerifier, g.id,
      ),
    ]);
  } catch {
    // UNIQUE on key_id or challenge_id: an identical retry raced us.
    const row = await readByKey(rc.env.DB, keyId);
    if (row) return replayAnswer(row, clientData.credentialVerifier, clientData.challengeId);
    throw new ApiError(409, "challenge_restart");
  }
  if (!outcome.ok) throw guardError(outcome.reason);
  if ((outcome.results[1]?.meta.changes ?? 0) === 0) {
    const row = await readByKey(rc.env.DB, keyId);
    if (row) return replayAnswer(row, clientData.credentialVerifier, clientData.challengeId);
    throw new ApiError(409, "challenge_restart");
  }
  return json(201, { installationId, status: "active", class: cls, serverTime: new Date().toISOString() });
}

async function consumeChallenge(rc: RequestContext, challengeId: string): Promise<void> {
  await guardedBatch(rc.env.DB, rc.ctx, (g) => [
    rc.env.DB.prepare(
      `UPDATE challenges SET consumed_at = ${NOW_MS}, consumed_by = ?2 WHERE id = ?1 AND consumed_at IS NULL AND ${g.where}`,
    ).bind(challengeId, g.id),
  ]);
}

/** The attested bundle version, or for a legacy attestation the client-reported
 *  build number (unauthenticated; see reportedBundleVersion). */
export function effectiveBundleVersion(rc: RequestContext, verified: { legacy: boolean; bundleVersion: string | null }): string | null {
  return verified.legacy ? reportedBundleVersion(rc.request.headers.get("user-agent")) : verified.bundleVersion;
}
