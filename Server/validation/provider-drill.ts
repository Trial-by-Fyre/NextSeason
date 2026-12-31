// Entry point of the provider Worker during validation/drill-p3.mjs only. It
// runs the real provider code every minute, but every provider request is
// answered from uploaded files: nothing reaches MotN or TVMaze. The stand-in's
// own usage count is in the journal database, so a restore can't rewind it.

import { CRON_MOTN, providerScheduled, type ProviderEnv } from "../src/provider";
import { monthlyPeriod } from "../src/quota";

interface DrillEnv extends ProviderEnv { ASSETS: Fetcher }

export default {
  async scheduled(_controller, env): Promise<void> {
    const fetcher = async (url: string): Promise<Response> => {
      const { host, pathname } = new URL(url);
      const file = (path: string) => env.ASSETS.fetch(`https://assets.invalid${path}`);
      if (host === "api.tvmaze.com") return file(`/episodes/${pathname.split("/")[2]}.json`);
      if (host !== "api.movieofthenight.com") throw new Error(`the drill has no answer for ${host}`);
      await env.JOURNAL.prepare(`INSERT INTO drill_calls (at, path) VALUES (?, ?)`).bind(Date.now(), pathname).run();
      const state = await env.JOURNAL.prepare(`UPDATE drill_motn SET used = used + 1 RETURNING used, granted, anchor_day`)
        .first<{ used: number; granted: number; anchor_day: number }>();
      const headers = {
        "x-quota-granted": String(state!.granted), "x-quota-used": String(state!.used),
        "x-quota-reset": new Date(monthlyPeriod(Date.now(), state!.anchor_day).endsAt).toISOString(),
      };
      const asset = await file(pathname === "/v4/countries" ? "/services.json.gz" : `/replies/${pathname.split("/")[3]}.json.gz`);
      if (!asset.ok || !asset.body) throw new Error("the drill's file is missing");
      // Unpacked while it is read, as with a compressed reply from MotN.
      return new Response(asset.body.pipeThrough(new DecompressionStream("gzip")), { headers });
    };
    const deps = { fetcher, now: () => Date.now() };
    await providerScheduled(CRON_MOTN, env, undefined, deps);
  },
} satisfies ExportedHandler<DrillEnv>;
