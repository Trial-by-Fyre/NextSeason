// Runs one cron job with its heartbeat, usage metering and error log. Shared by
// the public Worker and the provider Worker.

import { openContext, type WriteContext } from "./db/guarded";
import type { Env } from "./env";
import { errorCode, log } from "./log";
import { flushUsage, heartbeatFinish, heartbeatStart } from "./ops";

export async function runJob(
  env: Pick<Env, "DB">,
  name: string,
  intervalMs: number,
  job: (ctx: WriteContext) => Promise<{ providerCalls: number } | void>,
): Promise<void> {
  const ctx = await openContext(env.DB);
  let usage: { providerCalls: number } | undefined;
  try {
    await heartbeatStart(env.DB, ctx, name, intervalMs);
    usage = (await job(ctx)) ?? undefined;
    await heartbeatFinish(env.DB, ctx, name);
  } catch (error) {
    log("job_failed", { job: name, code: errorCode(error) });
    await heartbeatFinish(env.DB, ctx, name, errorCode(error)).catch(() => undefined);
    throw error;
  } finally {
    await flushUsage(env.DB, ctx, `cron:${name}`, usage).catch(() => undefined);
  }
}
