// DELETE /v1/installations/current (spec §2.7, Phase 2 §3.6): journaled
// `deleted`; allowed from every status except deleted (F11). 204 only after
// the journal row is committed.

import { DELETABLE_STATUSES } from "../http/auth";
import { requireAuth, type RequestContext } from "../http/context";
import { json } from "../http/errors";
import { installationGuard, runLiveOps } from "../security/live";

export async function handleDelete(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  await runLiveOps(rc, [{
    subject: `inst:${auth.installationId}`,
    action: "deleted",
    payload: { installationId: auth.installationId, verifier: auth.verifier, generation: auth.generation },
    credentialGeneration: auth.generation,
  }], () => [], installationGuard(rc, { statuses: DELETABLE_STATUSES }));
  return json(204, null);
}
