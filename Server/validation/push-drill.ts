// Entry point of the push Worker during validation/drill-p4.mjs only. It runs the
// real sender. Requests for the drill's made-up phones are answered here, after
// as long as Apple takes; requests for the one real test phone go to Apple, and
// never more than the drill allows. The databases never hold the real token.

import { pushScheduled, type PushEnv } from "../src/push";

interface DrillEnv extends PushEnv { APNS_DEVICE_TOKEN?: string }

/** Counts queries as D1's limit for one run does: a batch is one. */
function counting(db: D1Database, count: { n: number }): D1Database {
  const inner = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const once = <T>(result: T) => { count.n++; return result; };
    const w = {
      bind: (...values: unknown[]) => wrap(s.bind(...values)),
      first: (...a: []) => once(s.first(...a)), all: () => once(s.all()), run: () => once(s.run()), raw: (...a: []) => once(s.raw(...a)),
    } as unknown as D1PreparedStatement;
    inner.set(w, s);
    return w;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (all: D1PreparedStatement[]) => { count.n++; return db.batch(all.map((s) => inner.get(s)!)); },
  } as unknown as D1Database;
}

export async function drillRun(env: DrillEnv, scheduled: number, toApple: typeof fetch = fetch): Promise<void> {
  const count = { n: 0 };
  const real: { ms: number; status: number | null }[] = [];
  let requests = 0;
  const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    requests++;
    const [head, token] = [url.slice(0, url.lastIndexOf("/") + 1), url.slice(url.lastIndexOf("/") + 1)];
    if (token.startsWith("00d1")) {
      const { ms } = (await env.JOURNAL.prepare(`SELECT standin_ms AS ms FROM drill_push`).first<{ ms: number }>())!;
      await new Promise((r) => setTimeout(r, ms));
      return new Response(null, { status: 200, headers: { "apns-id": new Headers(init.headers).get("apns-id")! } });
    }
    const left = await env.JOURNAL.prepare(`UPDATE drill_push SET real_left = real_left - 1 WHERE real_left > 0 RETURNING real_left`).first();
    if (!left || !env.APNS_DEVICE_TOKEN) throw new Error("the drill allows no more real requests");
    const started = Date.now();
    let status: number | null = null;
    try {
      const response = await toApple(token.startsWith("00ea") ? head + env.APNS_DEVICE_TOKEN : url, init);
      status = response.status;
      return response;
    } finally {
      real.push({ ms: Date.now() - started, status });
    }
  };
  const started = Date.now();
  // The drill's own queries, which use env.JOURNAL directly, aren't counted.
  await pushScheduled({ ...env, DB: counting(env.DB, count), JOURNAL: counting(env.JOURNAL, count) }, { fetcher, clock: () => Date.now() });
  if (requests > 0) {
    await env.JOURNAL.prepare(`INSERT INTO drill_runs (at, scheduled, ms, requests, queries, real) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(started, scheduled, Date.now() - started, requests, count.n, JSON.stringify(real)).run();
  }
}

export default {
  async scheduled(controller, env): Promise<void> {
    await drillRun(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<DrillEnv>;
