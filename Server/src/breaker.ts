// One runner per provider and its outage breaker (#26 §2.3, §2.4). Outages
// are the provider's, not a show's, so they never count against work items.

import { guardedBatch, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import { raiseAlert, resolveAlert } from "./ops";

const FAILURES_TO_OPEN = 3;
const MAX_OPEN_MS = 30 * 60_000;
const HOUR = 3_600_000;

/** Takes the provider's runner lease; false if another run holds it. */
export async function acquireRunner(db: D1Database, ctx: WriteContext, provider: string, leaseMs: number): Promise<boolean> {
  const outcome = await guardedBatch(db, ctx, (g) => [db.prepare(
    `UPDATE provider_state SET lease_owner = ?1, lease_until = ${NOW_MS} + ?2
      WHERE provider = ?3 AND (lease_owner IS NULL OR lease_until < ${NOW_MS}) AND ${g.where}`,
  ).bind(ctx.owner, leaseMs, provider)]);
  return outcome.ok && outcome.results[0]!.meta.changes > 0;
}

export async function releaseRunner(db: D1Database, ctx: WriteContext, provider: string): Promise<void> {
  await guardedBatch(db, ctx, (g) => [db.prepare(
    `UPDATE provider_state SET lease_owner = NULL, lease_until = NULL WHERE provider = ?1 AND lease_owner = ?2 AND ${g.where}`,
  ).bind(provider, ctx.owner)]);
}

interface State { failures: number; open_level: number; open_until: number | null; opened_at: number | null }

/** Held by the one runner for the length of its run. */
export class Breaker {
  private constructor(
    private db: D1Database, private ctx: WriteContext, private provider: string, private state: State,
    private warnAfter: number, private criticalAfter: number,
  ) {}

  static async load(
    db: D1Database, ctx: WriteContext, provider: string, warnAfter = 2 * HOUR, criticalAfter = 12 * HOUR,
  ): Promise<Breaker> {
    const row = await db.prepare(`SELECT failures, open_level, open_until, opened_at FROM provider_state WHERE provider = ?`)
      .bind(provider).first<State>();
    return new Breaker(db, ctx, provider, row ?? { failures: 0, open_level: 0, open_until: null, opened_at: null }, warnAfter, criticalAfter);
  }

  /** Closed, or open long enough for one probe. */
  allows(now: number): boolean {
    return this.state.open_until === null || now >= this.state.open_until;
  }

  /** The last call was answered, so a failure now may be about one show only. */
  get clean(): boolean { return this.state.failures === 0; }
  get openUntil(): number | null { return this.state.open_until; }

  async success(): Promise<void> {
    if (this.state.failures === 0 && this.state.open_level === 0) return;
    this.state = { failures: 0, open_level: 0, open_until: null, opened_at: null };
    await this.save();
    await resolveAlert(this.db, this.ctx, `provider_outage:${this.provider}`);
  }

  /** A 429 opens it at once; a timeout, 5xx or network error on the third in a
   *  row. While it is open, a failed probe reopens it for longer. */
  async failure(now: number, options: { code: string; retryAfterMs?: number }): Promise<void> {
    const failures = this.state.failures + 1;
    const opens = failures >= FAILURES_TO_OPEN || this.state.open_level > 0 || options.code === "http_429";
    const level = opens ? Math.min(this.state.open_level + 1, 6) : 0;
    this.state = {
      failures, open_level: level,
      open_until: opens ? now + Math.max(Math.min(2 ** (level - 1) * 60_000, MAX_OPEN_MS), options.retryAfterMs ?? 0) : null,
      opened_at: this.state.opened_at ?? now,
    };
    await this.save();
    const outage = now - this.state.opened_at!;
    if (outage >= this.warnAfter) {
      await raiseAlert(this.db, this.ctx, `provider_outage:${this.provider}`, outage >= this.criticalAfter ? "critical" : "warning");
    }
  }

  private async save(): Promise<void> {
    const s = this.state;
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE provider_state SET failures = ?1, open_level = ?2, open_until = ?3, opened_at = ?4
        WHERE provider = ?5 AND lease_owner = ?6 AND ${g.where}`,
    ).bind(s.failures, s.open_level, s.open_until, s.opened_at, this.provider, this.ctx.owner)]);
  }
}
