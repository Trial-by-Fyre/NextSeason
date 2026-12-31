// NextSeason V2 backend Worker (Issues #24, #25).
// Phase 2 adds the HTTP API (registration, entitlements, Watchlist, tokens),
// the security catalog, replay, owner requests and lifecycle jobs.

import { getFlags, schemaCompatible } from "./config";
import { openContext, type WriteContext } from "./db/guarded";
import { getJournalFlags, purgeJournal, resolvePending } from "./journal";
import { errorCode, log } from "./log";
import { flushUsage, heartbeatFinish, heartbeatStart, raiseAlert, reportLegacyAttestations, watchdog } from "./ops";
import {
  consume, consumeDeadLetters, dispatch, outboxHealth, sweep,
  type DispatchMessage, type Handler,
} from "./outbox";
import { settleExpired } from "./quota";
import { checkRestoreCanary } from "./restore";
import { purge } from "./retention";
import { cleanupUnknownShows, runAdmission } from "./admission";
import { runHistoryRecovery } from "./entitlements/notifications";
import { runStatusJob } from "./entitlements/status-job";
import { handleRequest } from "./http/entry";
import { runLifecycle } from "./lifecycle";
import { runProjectionCron } from "./projection";
import { runOwnerRequests } from "./security/owner-requests";
import { runReplayJob } from "./security/replay";
import { defaultServices, type Services } from "./services";
import { readCheckpoint } from "./work";

export type { Env } from "./env";
import type { Env } from "./env";

let servicesCache: WeakMap<Env, Services> = new WeakMap();
export function servicesFor(env: Env): Services {
  let services = servicesCache.get(env);
  if (!services) {
    services = defaultServices(env);
    servicesCache.set(env, services);
  }
  return services;
}
/** Tests inject fakes here. */
export function setServicesForTest(env: Env, services: Services | undefined): void {
  if (services) servicesCache.set(env, services);
  else servicesCache = new WeakMap();
}

/** Outbox handlers by kind. #27 registers `fanout`; Phase 1 has none, so a
 *  fanout row parks with `unknown_kind` rather than being lost. */
export const handlers: Record<string, Handler> = {};

export const CRON_DISPATCH = "* * * * *";
export const CRON_MAINTENANCE = "*/5 * * * *";
export const CRON_DAILY = "17 3 * * *";

async function runJob(
  env: Env,
  name: string,
  intervalMs: number,
  job: (ctx: WriteContext) => Promise<void>,
): Promise<void> {
  const ctx = await openContext(env.DB);
  try {
    await heartbeatStart(env.DB, ctx, name, intervalMs);
    await job(ctx);
    await heartbeatFinish(env.DB, ctx, name);
  } catch (error) {
    log("job_failed", { job: name, code: errorCode(error) });
    await heartbeatFinish(env.DB, ctx, name, errorCode(error)).catch(() => undefined);
    throw error;
  } finally {
    await flushUsage(env.DB, ctx, `cron:${name}`).catch(() => undefined);
  }
}

export async function scheduled(cron: string, env: Env): Promise<void> {
  const journalFlags = await getJournalFlags(env.JOURNAL);
  const flags = await getFlags(env.DB);
  if (!schemaCompatible(flags)) {
    const ctx = await openContext(env.DB);
    await raiseAlert(env.DB, ctx, "schema_incompatible", "critical");
    return;
  }

  // During maintenance only the runbook-window jobs may run: the resolver
  // (step 1) and replay (step 3, Phase 2 §4.3). Both gate themselves.
  if (journalFlags.maintenanceMode) {
    if (cron === CRON_MAINTENANCE) {
      await resolvePending(env.JOURNAL, env.DB, { runbookWindow: true });
    }
    if (cron === CRON_MAINTENANCE || cron === CRON_DISPATCH) {
      await runReplayJob(env);
    }
    return;
  }

  const services = servicesFor(env);
  switch (cron) {
    case CRON_DISPATCH:
      if (flags.dispatchEnabled) {
        await runJob(env, "dispatch", 60_000, async (ctx) => {
          await dispatch({ db: env.DB, queue: env.DISPATCH }, ctx);
        });
      }
      await runJob(env, "minute", 60_000, async (ctx) => {
        await runOwnerRequests(env);
        await runProjectionCron(env);
        await runAdmission(env.DB, ctx);
      });
      return;
    case CRON_MAINTENANCE:
      await runJob(env, "maintenance", 5 * 60_000, async (ctx) => {
        await checkRestoreCanary({ db: env.DB, journal: env.JOURNAL }, ctx);
        await sweep({ db: env.DB, queue: env.DISPATCH }, ctx, { dispatchEnabled: flags.dispatchEnabled });
        await settleExpired(env.DB, ctx);
        await resolvePending(env.JOURNAL, env.DB);
        await outboxHealth(env.DB, ctx, { dispatchEnabled: flags.dispatchEnabled, maintenance: false });
        await watchdog(env.DB, ctx, { maintenance: false, dispatchEnabled: flags.dispatchEnabled });
        await runStatusJob(env, services, ctx, flags);
        // A history recovery window in progress resumes every 5 minutes (F13).
        if (await readCheckpoint(env.DB, "history_recovery")) {
          await runHistoryRecovery(env, services, ctx, historyLimits(env, flags));
        }
      });
      return;
    case CRON_DAILY:
      await runJob(env, "retention", 24 * 60 * 60_000, async (ctx) => {
        // Read-only, and first, so a failure in a later step can't lose the
        // day's report, nor the report stop those steps.
        await reportLegacyAttestations(env.DB)
          .catch((error) => log("job_failed", { job: "attestation_report", code: errorCode(error) }));
        await purge(env.DB, ctx);
        await purgeJournal(env.JOURNAL);
        await runLifecycle(env, ctx, flags);
        await cleanupUnknownShows(env.DB, ctx);
        await runHistoryRecovery(env, services, ctx, historyLimits(env, flags));
      });
      return;
  }
}

function historyLimits(env: Env, flags: Awaited<ReturnType<typeof getFlags>>) {
  return {
    historyHourly: env.BACKEND === "prod" ? flags.appleHistoryHourly : Math.max(1, Math.floor(flags.appleHistoryHourly / 10)),
    verificationsHourly: flags.verificationsHourly,
  };
}

/** Queue entry point. Consumers write a heartbeat and usage per batch (L7). */
export async function queue(batch: MessageBatch<DispatchMessage>, env: Env): Promise<void> {
  const deps = { db: env.DB, journal: env.JOURNAL };
  const dlq = batch.queue.endsWith("-dlq");
  const name = dlq ? "dlq_consumer" : "consumer";
  const usage = { rowsRead: 0, rowsWritten: 0 };
  if (dlq) {
    await consumeDeadLetters(deps, batch, usage);
  } else {
    await consume(deps, batch, handlers, usage);
  }
  if ((await getJournalFlags(env.JOURNAL)).maintenanceMode) return;
  const ctx = await openContext(env.DB);
  ctx.usage.rowsRead += usage.rowsRead;
  ctx.usage.rowsWritten += usage.rowsWritten;
  await heartbeatStart(env.DB, ctx, name, 5 * 60_000).catch(() => undefined);
  await heartbeatFinish(env.DB, ctx, name).catch(() => undefined);
  await flushUsage(env.DB, ctx, `queue:${name}`, { queueMessages: batch.messages.length }).catch(() => undefined);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, servicesFor(env), (p) => ctx.waitUntil(p));
  },

  async scheduled(controller, env): Promise<void> {
    await scheduled(controller.cron, env);
  },

  async queue(batch, env): Promise<void> {
    await queue(batch, env);
  },
} satisfies ExportedHandler<Env, DispatchMessage>;
