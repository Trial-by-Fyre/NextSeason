// POST /v1/challenges (spec §2.3, Phase 2 §3.1). `register` is
// unauthenticated; `upgrade` is authenticated and binds the installation.

import { incrementMany, perIpAllowed } from "../counters";
import { NOW_MS, newId } from "../db/sql";
import { authenticate, base64urlEncode } from "../http/auth";
import type { RequestContext } from "../http/context";
import { parseJson } from "../http/body";
import { ApiError, badRequest, json, rateLimited } from "../http/errors";
import { commit } from "../security/live";

export const CHALLENGE_TTL_MS = 24 * 60 * 60 * 1000;

export async function handleChallenge(rc: RequestContext): Promise<Response> {
  const body = parseJson(rc);
  const purpose = body.purpose;
  if (purpose !== "register" && purpose !== "upgrade") throw badRequest("purpose");
  if (!rc.flags.registrationEnabled) throw new ApiError(503, "registration_unavailable", { retryAfter: 3600 });
  let installationId: string | null = null;
  if (purpose === "register") {
    if (!(await perIpAllowed(rc.env.IP_LIMITER, rc.ip))) throw rateLimited(60);
    const admitted = await incrementMany(rc.env.DB, rc.ctx, [{ name: "challenges_register", windowMs: 3_600_000, limit: 300 }]);
    if (!admitted.admitted) throw rateLimited(admitted.retryAfterS);
  } else {
    rc.auth = await authenticate(rc);
    if (rc.auth.status !== "provisional") throw new ApiError(409, "already_upgraded");
    installationId = rc.auth.installationId;
    const admitted = await incrementMany(rc.env.DB, rc.ctx, [
      { name: "authenticated", windowMs: 3_600_000, limit: rc.flags.authenticatedHourly },
      { name: `upgrade_challenge:${installationId}`, windowMs: 3_600_000, limit: 10 },
    ]);
    if (!admitted.admitted) throw rateLimited(admitted.retryAfterS);
  }
  const id = newId();
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  await commit(rc, (g) => [
    rc.env.DB.prepare(
      `INSERT INTO challenges (id, purpose, environment, installation_id, challenge, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ${NOW_MS}, ${NOW_MS} + ?6 WHERE ${g.where}`,
    ).bind(id, purpose, rc.env.BACKEND, installationId, bytes, CHALLENGE_TTL_MS),
  ]);
  return json(201, {
    challengeId: id,
    challenge: base64urlEncode(bytes),
    expiresAt: new Date(rc.now + CHALLENGE_TTL_MS).toISOString(),
  });
}
