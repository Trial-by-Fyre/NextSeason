// Global counters for rate and workload limits (design §7.2, spec §8). An
// increment is refused at the limit in the same statement, so concurrent
// increments admit exactly `limit`.

import { guardedBatch, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";

export type CounterResult = { admitted: true } | { admitted: false; retryAfterS: number };

export async function increment(
  db: D1Database,
  ctx: WriteContext,
  name: string,
  windowMs: number,
  limit: number,
): Promise<CounterResult> {
  const window = `(${NOW_MS} / ${windowMs}) * ${windowMs}`;
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO counters (name, window_start, count)
       SELECT ?1, ${window}, 1 WHERE ?2 > 0 AND ${g.where}
       ON CONFLICT (name, window_start) DO UPDATE SET count = count + 1
       WHERE counters.count < ?2
       RETURNING window_start`,
    ).bind(name, limit),
  ]);
  if (outcome.ok && outcome.results[0]!.meta.changes > 0) return { admitted: true };
  const now = await db.prepare(`SELECT ${NOW_MS} AS now`).first<{ now: number }>();
  const remaining = windowMs - ((now?.now ?? 0) % windowMs);
  return { admitted: false, retryAfterS: Math.ceil(remaining / 1000) };
}

/** Per-IP limits use the Workers Rate Limiting binding: approximate and per
 *  location, so never the only control (spec §8). IPv6 is keyed on the /64. */
export function rateLimitKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const groups = expandIPv6(ip);
  return groups.slice(0, 4).join(":") + "::/64";
}

function expandIPv6(ip: string): string[] {
  const [head, tail] = ip.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""));
}

export async function perIpAllowed(limiter: RateLimit | undefined, ip: string): Promise<boolean> {
  if (!limiter) return true;
  const { success } = await limiter.limit({ key: rateLimitKey(ip) });
  return success;
}

export interface CounterSpec {
  name: string;
  windowMs: number;
  limit: number;
  /** Units to reserve (default 1). Refused unless all of them fit. */
  units?: number;
}

export class CounterGuardFailed extends Error {
  readonly code = "guard_failed";
  constructor(readonly reason: string) {
    super(`counter batch refused: ${reason}`);
  }
}

/**
 * Several counters in one guarded batch (Phase 2 §2.2 step 7–8, §3.2). Each
 * counter is refused at its limit in its own statement. Returns the first
 * refusal; counters that admitted stay counted (a small over-count on
 * refusal is acceptable for abuse limits).
 */
export async function incrementMany(
  db: D1Database,
  ctx: WriteContext,
  specs: CounterSpec[],
): Promise<CounterResult> {
  if (specs.length === 0) return { admitted: true };
  const outcome = await guardedBatch(db, ctx, (g) => specs.map((s) => {
    const window = `(${NOW_MS} / ${s.windowMs}) * ${s.windowMs}`;
    return db.prepare(
      `INSERT INTO counters (name, window_start, count)
       SELECT ?1, ${window}, ?3 WHERE ?3 <= ?2 AND ${g.where}
       ON CONFLICT (name, window_start) DO UPDATE SET count = count + ?3
       WHERE counters.count + ?3 <= ?2
       RETURNING window_start`,
    ).bind(s.name, s.limit, s.units ?? 1);
  }));
  // A fenced or expired context is not a rate limit: the request must fail
  // as unavailable (it started before maintenance or a restore).
  if (!outcome.ok) throw new CounterGuardFailed(outcome.reason);
  const refused = specs.findIndex((_, i) => outcome.results[i]!.meta.changes === 0);
  if (refused < 0) return { admitted: true };
  const windowMs = specs[refused]!.windowMs;
  const now = await db.prepare(`SELECT ${NOW_MS} AS now`).first<{ now: number }>();
  return { admitted: false, retryAfterS: Math.ceil((windowMs - ((now?.now ?? 0) % windowMs)) / 1000) };
}
