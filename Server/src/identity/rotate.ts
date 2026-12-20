// POST /v1/credentials/rotate (spec §2.2, Phase 2 §3.5). Setting the pending
// verifier isn't journaled (the old secret still works); promotion is (auth.ts).

import { NOW_MS } from "../db/sql";
import { isVerifier } from "../http/auth";
import { parseJson } from "../http/body";
import { requireAuth, type RequestContext } from "../http/context";
import { ApiError, badRequest, json } from "../http/errors";
import { commit, installationGuard } from "../security/live";
import { DAY_MS } from "../security/sql";

export async function handleRotate(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const { newVerifier } = parseJson(rc);
  if (!isVerifier(newVerifier) || newVerifier === auth.verifier) throw badRequest("newVerifier");
  const results = await commit(rc, (g) => [
    rc.env.DB.prepare(
      `UPDATE installations SET pending_verifier = ?2,
              pending_verifier_expires_at = CASE WHEN pending_verifier = ?2 AND pending_verifier_expires_at > ${NOW_MS}
                                                 THEN pending_verifier_expires_at ELSE ${NOW_MS} + ?3 END
        WHERE id = ?1 AND (pending_verifier IS NULL OR pending_verifier = ?2 OR pending_verifier_expires_at <= ${NOW_MS})
          AND ${g.where}`,
    ).bind(auth.installationId, newVerifier, 7 * DAY_MS),
  ], installationGuard(rc));
  if ((results[0]?.meta.changes ?? 0) === 0) throw new ApiError(409, "rotation_pending");
  return json(202, { state: "pending" });
}
