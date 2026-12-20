// Live journaled operations from request handlers (Phase 2 §2.2, §4.1): the
// captured journal fence, the installation guard, and error mapping.

import { guardedBatch, type Guard, type InstallationGuard } from "../db/guarded";
import { runJournaled, type JournalEntry } from "../journal";
import { explainInstallationChange, LIVE_STATUSES } from "../http/auth";
import type { RequestContext } from "../http/context";
import { ApiError, guardError, subjectBusy, unavailable } from "../http/errors";
import { effectStatements, type Payload } from "./catalog";

export function installationGuard(
  rc: RequestContext,
  options: { statuses?: readonly string[]; extraWhere?: string; extraParams?: unknown[] } = {},
): InstallationGuard {
  const auth = rc.auth;
  if (!auth) throw new Error("installation guard needs authentication");
  return {
    id: auth.installationId,
    generation: auth.generation,
    allowedStatuses: options.statuses ?? LIVE_STATUSES,
    ...(options.extraWhere ? { extraWhere: options.extraWhere, extraParams: options.extraParams ?? [] } : {}),
  };
}

/** A guarded batch from a handler; failures become client errors. */
export async function commit(
  rc: RequestContext,
  build: (g: Guard) => D1PreparedStatement[],
  installation?: InstallationGuard,
): Promise<D1Result[]> {
  const outcome = await guardedBatch(rc.env.DB, rc.ctx, build, installation ? { installation } : {});
  if (outcome.ok) return outcome.results;
  if (outcome.reason === "installation_changed") throw await explainInstallationChange(rc);
  throw guardError(outcome.reason);
}

export interface LiveOp {
  subject: string;
  action: string;
  payload: Payload;
  credentialGeneration?: number;
}

/**
 * Runs catalog operations (one or several, R1) together with extra
 * statements in one journaled main batch. Effects come from the catalog so
 * live and replayed effects can't drift.
 */
export async function runLiveOps(
  rc: RequestContext,
  ops: LiveOp[],
  extra: (g: Guard) => D1PreparedStatement[],
  installation?: InstallationGuard,
  options: { before?: (g: Guard) => D1PreparedStatement[] } = {},
): Promise<D1Result[]> {
  const entries: JournalEntry[] = ops.map((o) => ({
    subject: o.subject, action: o.action, payload: o.payload,
    ...(o.credentialGeneration !== undefined ? { credentialGeneration: o.credentialGeneration } : {}),
  }));
  const outcome = await runJournaled(rc.deps, rc.ctx, entries, (g, opIds) => [
    ...(options.before?.(g) ?? []),
    ...ops.flatMap((o, i) => effectStatements({
      db: rc.env.DB, where: g.where, opId: opIds[i]!, subject: o.subject, backend: rc.env.BACKEND, mode: "live",
    }, o.action, o.payload)),
    ...extra(g),
  ], { ...(installation ? { installation } : {}), journalFence: rc.journalFence });
  if (outcome.ok) return outcome.results;
  switch (outcome.reason) {
    case "subject_busy":
      throw subjectBusy();
    case "installation_changed":
      throw await explainInstallationChange(rc);
    case "fenced":
    case "expired":
      throw guardError(outcome.reason);
    default:
      throw unavailable();
  }
}

export { ApiError };
