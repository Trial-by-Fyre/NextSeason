// NextSeason V2 backend Worker (Issue #24, Phase 1).
// Phase 1 has no public routes: every HTTP request gets 404. Registration,
// entitlements, Watchlist, tokens and reconcile arrive with #25.

import { getFlags, schemaCompatible } from "./config";
import { openContext, type WriteContext } from "./db/guarded";
import { getJournalFlags, purgeJournal, resolvePending } from "./journal";
import { errorCode, log } from "./log";
import { flushUsage, heartbeatFinish, heartbeatStart, raiseAlert, watchdog } from "./ops";
import {
  consume, consumeDeadLetters, dispatch, outboxHealth, sweep,
  type DispatchMessage, type Handler,
} from "./outbox";
import { settleExpired } from "./quota";
import { checkRestoreCanary } from "./restore";
import { purge } from "./retention";

export interface Env {
  BACKEND: "dev" | "beta" | "prod";
  DB: D1Database;
  JOURNAL: D1Database;
  DISPATCH: Queue<DispatchMessage>;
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

  // During maintenance only the runbook-window resolver may run.
  if (journalFlags.maintenanceMode) {
    if (cron === CRON_MAINTENANCE) {
      await resolvePending(env.JOURNAL, env.DB, { runbookWindow: true });
    }
    return;
  }

  switch (cron) {
    case CRON_DISPATCH:
      if (flags.dispatchEnabled) {
        await runJob(env, "dispatch", 60_000, async (ctx) => {
          await dispatch({ db: env.DB, queue: env.DISPATCH }, ctx);
        });
      }
      return;
    case CRON_MAINTENANCE:
      await runJob(env, "maintenance", 5 * 60_000, async (ctx) => {
        await checkRestoreCanary({ db: env.DB, journal: env.JOURNAL }, ctx);
        await sweep({ db: env.DB, queue: env.DISPATCH }, ctx, { dispatchEnabled: flags.dispatchEnabled });
        await settleExpired(env.DB, ctx);
        await resolvePending(env.JOURNAL, env.DB);
        await outboxHealth(env.DB, ctx, { dispatchEnabled: flags.dispatchEnabled, maintenance: false });
        await watchdog(env.DB, ctx, { maintenance: false, dispatchEnabled: flags.dispatchEnabled });
      });
      return;
    case CRON_DAILY:
      await runJob(env, "retention", 24 * 60 * 60_000, async (ctx) => {
        await purge(env.DB, ctx);
        await purgeJournal(env.JOURNAL);
      });
      return;
  }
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
  async fetch(): Promise<Response> {
    return Response.json({ error: "not_found" }, { status: 404 });
  },

  async scheduled(controller, env): Promise<void> {
    await scheduled(controller.cron, env);
  },

  async queue(batch, env): Promise<void> {
    await queue(batch, env);
  },
} satisfies ExportedHandler<Env, DispatchMessage>;
