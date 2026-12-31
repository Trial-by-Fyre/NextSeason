// The provider Worker (#26 §2.3): TVMaze polling, in its own Worker so that slow
// or failing provider work can't touch the public API or dispatch. It records
// events and outbox rows; the public Worker's minute job sends them on.

import { getFlags, schemaCompatible } from "./config";
import { openContext } from "./db/guarded";
import type { Env } from "./env";
import { runJob } from "./job";
import { readJournalFlagsUncached } from "./journal";
import { log } from "./log";
import { raiseAlert } from "./ops";
import { defaultDeps, runTvmaze, type RunDeps } from "./tvmaze/run";

export type ProviderEnv = Pick<Env, "BACKEND" | "DB" | "JOURNAL">;

export const CRON_TVMAZE = "*/2 * * * *";

export async function providerScheduled(cron: string, env: ProviderEnv, deps: RunDeps = defaultDeps): Promise<void> {
  // Uncached: during a restore no provider work may even start.
  if ((await readJournalFlagsUncached(env.JOURNAL)).maintenanceMode) return;
  const flags = await getFlags(env.DB);
  if (!schemaCompatible(flags)) {
    await raiseAlert(env.DB, await openContext(env.DB), "schema_incompatible", "critical");
    return;
  }
  if (cron !== CRON_TVMAZE || !flags.tvmazeEnabled) return;
  await runJob(env, "tvmaze", 2 * 60_000, async (ctx) => {
    const summary = await runTvmaze(env.DB, ctx, deps);
    log("tvmaze_run", { ...summary, outcome: summary.skipped ?? "done" });
    return { providerCalls: summary.requests };
  });
}

export default {
  async scheduled(controller, env): Promise<void> {
    await providerScheduled(controller.cron, env);
  },
} satisfies ExportedHandler<ProviderEnv>;
