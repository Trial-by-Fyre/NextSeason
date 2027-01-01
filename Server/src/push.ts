// The push Worker (#27 §2.1), one per backend: the only holder of the APNs key.
// It has no public address and runs every minute. The public Worker creates the
// deliveries; this one checks them once more, sends them and records the result.

import { getFlags, schemaCompatible } from "./config";
import { openContext } from "./db/guarded";
import type { Env } from "./env";
import { runJob } from "./job";
import { readJournalFlagsUncached } from "./journal";
import { log } from "./log";
import { raiseAlert } from "./ops";
import type { Keys } from "./push/apns";
import { defaultPushDeps, runPush, type PushDeps } from "./push/run";

export type PushEnv = Pick<Env, "BACKEND" | "DB" | "JOURNAL" | "TEAM_ID" | "BUNDLE_ID"> & {
  /** Secrets of this Worker only. */
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
};

function keysOf(env: PushEnv): Keys | null {
  const { BACKEND: backend, TEAM_ID: teamId, BUNDLE_ID: topic, APNS_KEY_ID: keyId, APNS_PRIVATE_KEY: privateKey } = env;
  return teamId && topic && keyId && privateKey ? { backend, teamId, topic, keyId, privateKey } : null;
}

export async function pushScheduled(env: PushEnv, deps: PushDeps = defaultPushDeps): Promise<void> {
  // Uncached: during a restore nothing may be sent.
  if ((await readJournalFlagsUncached(env.JOURNAL)).maintenanceMode) return;
  if (!schemaCompatible(await getFlags(env.DB))) {
    await raiseAlert(env.DB, await openContext(env.DB), "schema_incompatible", "critical");
    return;
  }
  // Declared as every two minutes, so the watchdog reports six minutes of silence.
  await runJob(env, "push", 2 * 60_000, async (ctx) => {
    const summary = await runPush({ db: env.DB, journal: env.JOURNAL }, ctx, keysOf(env), deps);
    log("push_run", { ...summary, outcome: summary.skipped ?? "done" });
    return { providerCalls: summary.requests };
  });
}

export default {
  async scheduled(_controller, env): Promise<void> {
    await pushScheduled(env);
  },
} satisfies ExportedHandler<PushEnv>;
