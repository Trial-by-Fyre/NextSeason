// Verification budget (Phase 2 §3.2, F12): every cryptographic verification
// is counted, and a request reserves its maximum count before verifying.

import { incrementMany } from "../counters";
import type { RequestContext } from "../http/context";
import { ApiError } from "../http/errors";

export class BudgetExhausted extends Error {
  readonly code = "verification_budget";
  constructor(readonly retryAfterS: number) {
    super("verification budget exhausted");
  }
}

export async function reserveVerificationUnits(
  db: D1Database,
  ctx: RequestContext["ctx"],
  hourlyLimit: number,
  units: number,
): Promise<{ ok: true } | { ok: false; retryAfterS: number }> {
  if (units <= 0) return { ok: true };
  const admitted = await incrementMany(db, ctx, [{ name: "verifications", windowMs: 3_600_000, limit: hourlyLimit, units }]);
  return admitted.admitted ? { ok: true } : { ok: false, retryAfterS: admitted.retryAfterS };
}

/** For HTTP handlers: refuses with 503 when the hourly budget can't cover it. */
export async function reserveVerifications(rc: RequestContext, units: number): Promise<void> {
  const r = await reserveVerificationUnits(rc.env.DB, rc.ctx, rc.flags.verificationsHourly, units);
  if (!r.ok) throw new ApiError(503, "temporarily_unavailable", { retryAfter: r.retryAfterS });
}
