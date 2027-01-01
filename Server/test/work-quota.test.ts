import { describe, expect, it } from "vitest";
import { openContext } from "../src/db/guarded";
import { increment } from "../src/counters";
import { claimWork, completeWork, failWork, requestWork } from "../src/work";
import {
  commit, markDispatched, monthlyPeriod, monthlyPeriodKey, MOTN_POLICY, reconcileFromHeader, release, reserve, settleExpired,
  type QuotaPolicy,
} from "../src/quota";
import { count, db, faulty, journal, setFlag, setMaintenance, useFreshDatabases } from "./helpers";

useFreshDatabases();

const deps = () => ({ db: db(), journal: journal() });
/** A period that doesn't end during the test. */
const P1 = { key: "p1", endsAt: Number.MAX_SAFE_INTEGER };
const bucket = (period = "p1", provider = "motn") =>
  db().prepare(`SELECT used, reserved, provisional_used, provisional_reserved FROM quota_buckets
                 WHERE provider = ? AND period_key = ?`).bind(provider, period)
    .first<{ used: number; reserved: number; provisional_used: number; provisional_reserved: number }>();

describe("work items (design §6)", () => {
  it("50 installations requesting one show create one work item (P1-16)", async () => {
    const ctx = await openContext(db());
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => requestWork(db(), ctx, { kind: "tvmaze_detail", showId: 7, dueAt: 1000 + i })),
    );
    expect(await count(`SELECT COUNT(*) FROM work_items`)).toBe(1);
    expect(await count(`SELECT due_at FROM work_items`)).toBe(1000);
  });

  it("two runners claim the same item: one lease; the stale holder commits nothing (P1-17)", async () => {
    const setup = await openContext(db());
    await requestWork(db(), setup, { kind: "k", showId: 1, dueAt: 0 });
    const a = await openContext(db());
    const b = await openContext(db());
    const [ca, cb] = await Promise.all([claimWork(db(), a, "k", 10), claimWork(db(), b, "k", 10)]);
    expect(ca.length + cb.length).toBe(1);

    // Holder A's lease expires and B takes over; A's completion is refused.
    const holder = ca.length ? a : b;
    const other = ca.length ? b : a;
    const item = (ca[0] ?? cb[0])!;
    await db().prepare(`UPDATE work_items SET lease_until = 0`).run();
    expect(await claimWork(db(), other, "k", 10)).toHaveLength(1);
    expect(await completeWork(db(), holder, item.id, 999, (cond) => [
      db().prepare(`INSERT INTO checkpoints (name, value_json, updated_at) SELECT 'stale', '1', 0 WHERE ${cond}`),
    ])).toBe(false);
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(0);
    expect(await completeWork(db(), other, item.id, 999)).toBe(true);
  });

  it("a crashed runner's lease is reclaimed after expiry (P1-18)", async () => {
    const ctx = await openContext(db());
    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 0 });
    expect(await claimWork(db(), await openContext(db()), "k", 10)).toHaveLength(1);
    expect(await claimWork(db(), await openContext(db()), "k", 10)).toHaveLength(0);
    await db().prepare(`UPDATE work_items SET lease_until = 0`).run();
    expect(await claimWork(db(), await openContext(db()), "k", 10)).toHaveLength(1);
  });

  it("a priority request made mid-lease is honored at completion (P1-18a)", async () => {
    const ctx = await openContext(db());
    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 0 });
    const [item] = await claimWork(db(), ctx, "k", 1);
    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 5_000, priority: 9 });
    await completeWork(db(), ctx, item!.id, 86_400_000);
    expect(await count(`SELECT due_at FROM work_items`)).toBe(5_000);
  });

  it("provider outage: backoff, then parked after 8 failures with bounded attempts (P1-19)", async () => {
    const ctx = await openContext(db());
    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 0 });
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) {
      await db().prepare(`UPDATE work_items SET due_at = 0`).run();
      const [item] = await claimWork(db(), ctx, "k", 1);
      outcomes.push(await failWork(db(), ctx, item!.id, "http_503"));
    }
    expect(outcomes.slice(0, 7).every((o) => o === "retry")).toBe(true);
    expect(outcomes[7]).toBe("parked");
    const row = await db().prepare(`SELECT state, attempts, due_at FROM work_items`).first<{ state: string; attempts: number; due_at: number }>();
    expect(row).toMatchObject({ state: "parked", attempts: 8 });
    expect(row!.due_at - ctx.start).toBeGreaterThan(23 * 60 * 60 * 1000); // daily retry
  });
});

describe("quota reservations (design §7.1)", () => {
  const small: QuotaPolicy = {
    provider: "motn", hardLimit: 12, planningLimit: 10, provisionalLimit: 3, maxUnitsPerReservation: 10,
  };

  it("concurrent reservations never exceed the planning limit (P1-20)", async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, async () => reserve(deps(), await openContext(db()), small, "p1", 1, "normal")),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "quota_exhausted")).toBe(true);
    expect(await bucket()).toMatchObject({ used: 0, reserved: 10 });
  });

  it("provisional work stops at its reserve; normal work continues (P1-21)", async () => {
    const ctx = await openContext(db());
    const provisional = [];
    for (let i = 0; i < 5; i++) provisional.push(await reserve(deps(), ctx, small, "p1", 1, "provisional"));
    expect(provisional.filter((r) => r.ok)).toHaveLength(3);
    expect(provisional[3]).toEqual({ ok: false, reason: "provisional_exhausted" });
    expect((await reserve(deps(), ctx, small, "p1", 7, "normal")).ok).toBe(true);
    expect(await bucket()).toMatchObject({ reserved: 10, provisional_reserved: 3 });
  });

  it("commit and release move units; an expired reservation counts as used; a late commit does nothing (P1-22)", async () => {
    const ctx = await openContext(db());
    const a = await reserve(deps(), ctx, small, "p1", 2, "normal");
    const b = await reserve(deps(), ctx, small, "p1", 3, "normal");
    const c = await reserve(deps(), ctx, small, "p1", 1, "provisional");
    if (!a.ok || !b.ok || !c.ok) throw new Error("reserve failed");
    expect(await markDispatched(db(), ctx, a.reservationId, P1)).toBe(true);
    expect(await commit(deps(), ctx, a.reservationId, 1)).toBe(true);
    expect(await release(db(), ctx, b.reservationId)).toBe(true);
    await db().prepare(`UPDATE quota_reservations SET expires_at = 0 WHERE id = ?`).bind(c.reservationId).run();
    expect(await settleExpired(db(), ctx)).toBe(1);
    expect(await commit(deps(), ctx, c.reservationId)).toBe(false);
    expect(await bucket()).toMatchObject({ used: 2, reserved: 0, provisional_used: 1, provisional_reserved: 0 });
  });

  it("a new period's bucket is created inside the reservation batch (P1-22a)", async () => {
    const ctx = await openContext(db());
    const jan = monthlyPeriodKey(Date.UTC(2027, 0, 14), 15);
    const feb = monthlyPeriodKey(Date.UTC(2027, 0, 15), 15);
    expect(jan).toBe("2026-12@15");
    expect(feb).toBe("2027-01@15");
    const bulk = { ...MOTN_POLICY, maxUnitsPerReservation: 1000, enabledFlag: undefined, exclusiveAccount: false };
    expect((await reserve(deps(), ctx, bulk, jan, 800, "normal")).ok).toBe(true);
    expect((await reserve(deps(), ctx, bulk, jan, 1, "normal")).ok).toBe(false);
    const late = await reserve(deps(), ctx, bulk, feb, 1, "normal");
    expect(late.ok).toBe(true);
    // A reservation is charged to its own period; it can't be dispatched once
    // the cycle has moved on (F3).
    if (!late.ok) throw new Error();
    expect(await markDispatched(db(), ctx, late.reservationId, { key: "2027-02@15", endsAt: Number.MAX_SAFE_INTEGER })).toBe(false);
    expect(await markDispatched(db(), ctx, late.reservationId, { key: feb, endsAt: Number.MAX_SAFE_INTEGER })).toBe(true);
  });

  it("provider header raises usage and never lowers it (P1-23)", async () => {
    const ctx = await openContext(db());
    await reserve(deps(), ctx, small, "p1", 1, "normal");
    await reconcileFromHeader(deps(), ctx, "motn", "p1", 6);
    await reconcileFromHeader(deps(), ctx, "motn", "p1", 2);
    expect((await bucket())!.used).toBe(6);
  });

  it("checkpoints both high-water marks before the call and refuses during maintenance (F3)", async () => {
    const ctx = await openContext(db());
    await reserve(deps(), ctx, small, "p1", 4, "normal");
    await reserve(deps(), ctx, small, "p1", 2, "provisional");
    const cp = await journal().prepare(`SELECT * FROM quota_checkpoints`).first<Record<string, number>>();
    expect(cp).toMatchObject({ used_high_water: 6, provisional_high_water: 2, hard_limit: 12, planning_limit: 10, provisional_limit: 3 });
    await setMaintenance(true);
    expect(await reserve(deps(), ctx, small, "p1", 1, "normal")).toEqual({ ok: false, reason: "journal_refused" });
    expect((await bucket())!.reserved).toBe(6); // returned
  });

  it("a journal failure during the checkpoint releases the reservation; no call (F3)", async () => {
    const ctx = await openContext(db());
    const broken = new Proxy(journal(), {
      get(obj, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("INSERT INTO quota_checkpoints")) throw new Error("D1_ERROR: journal down");
            return obj.prepare(sql);
          };
        }
        const v = Reflect.get(obj, prop);
        return typeof v === "function" ? v.bind(obj) : v;
      },
    });
    expect(await reserve({ db: db(), journal: broken }, ctx, small, "p1", 2, "normal"))
      .toEqual({ ok: false, reason: "journal_refused" });
    expect(await bucket()).toMatchObject({ used: 0, reserved: 0 });
  });

  it("reservations can't be reused, oversized or used while the provider is off (P1-39, P1-24, F8, L6)", async () => {
    const ctx = await openContext(db());
    await expect(reserve(deps(), ctx, small, "p1", 11, "normal")).rejects.toThrow(/units/);
    const a = await reserve(deps(), ctx, small, "p1", 1, "normal");
    const b = await reserve(deps(), ctx, small, "p1", 1, "normal");
    if (!a.ok || !b.ok) throw new Error();
    // Released: can't be dispatched or committed.
    expect(await release(db(), ctx, a.reservationId)).toBe(true);
    expect(await markDispatched(db(), ctx, a.reservationId, P1)).toBe(false);
    expect(await commit(deps(), ctx, a.reservationId)).toBe(false);
    // Dispatched once only; can't be released; commit once only.
    expect(await commit(deps(), ctx, b.reservationId)).toBe(false); // not dispatched yet
    expect(await markDispatched(db(), ctx, b.reservationId, P1)).toBe(true);
    expect(await markDispatched(db(), ctx, b.reservationId, P1)).toBe(false);
    expect(await release(db(), ctx, b.reservationId)).toBe(false);
    expect(await commit(deps(), ctx, b.reservationId)).toBe(true);
    expect(await commit(deps(), ctx, b.reservationId)).toBe(false);
    expect(await bucket()).toMatchObject({ used: 1, reserved: 0 });
    // Kill switch (motn_enabled is off by default).
    expect(await reserve(deps(), ctx, MOTN_POLICY, "p1", 1, "normal")).toEqual({ ok: false, reason: "provider_disabled" });
    await setFlag("motn_enabled", "1");
    // On, but this backend doesn't hold the account (#26 §4.6).
    expect(await reserve(deps(), ctx, MOTN_POLICY, "p1", 1, "normal")).toEqual({ ok: false, reason: "not_active" });
    await db().prepare(`UPDATE provider_state SET activated_at = 1 WHERE provider = 'motn'`).run();
    expect((await reserve(deps(), ctx, MOTN_POLICY, "p1", 1, "normal")).ok).toBe(true);
  });

  it("an expired dispatched reservation is settled as used (the call may have happened)", async () => {
    const ctx = await openContext(db());
    const r = await reserve(deps(), ctx, small, "p1", 2, "normal");
    if (!r.ok) throw new Error();
    await markDispatched(db(), ctx, r.reservationId, P1);
    await db().prepare(`UPDATE quota_reservations SET expires_at = 0`).run();
    expect(await settleExpired(db(), ctx)).toBe(1);
    expect(await bucket()).toMatchObject({ used: 2, reserved: 0 });
  });

  it("a timeout after a reserve commit over-counts at worst; a re-claim after a timeout is the same lease (P1-3a)", async () => {
    // Reserve: batch 1 commits, then reports a timeout. The caller gives up
    // (no call); the orphaned reservation expires and is counted as used.
    const flaky = faulty(db(), { fault: (i) => (i === 1 ? "timeout_after_commit" : undefined) });
    const ctx = await openContext(db());
    await expect(reserve({ db: flaky, journal: journal() }, ctx, small, "p1", 2, "normal")).rejects.toThrow(/timeout/);
    expect((await bucket())!.reserved).toBe(2);
    await db().prepare(`UPDATE quota_reservations SET expires_at = 0`).run();
    await settleExpired(db(), ctx);
    expect(await bucket()).toMatchObject({ used: 2, reserved: 0 });

    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 0 });
    const claimFlaky = faulty(db(), { fault: (i) => (i === 1 ? "timeout_after_commit" : undefined) });
    await expect(claimWork(claimFlaky, ctx, "k", 1)).rejects.toThrow(/timeout/);
    // Retrying the claim in the same context finds the lease it already holds.
    const held = await db().prepare(`SELECT lease_owner FROM work_items`).first<{ lease_owner: string }>();
    expect(held!.lease_owner).toBe(ctx.owner);
    expect(await completeWork(db(), ctx, (await db().prepare(`SELECT id FROM work_items`).first<{ id: string }>())!.id, 0)).toBe(true);
  });
});

describe("quota edge cases before live MotN (ChatGPT follow-up 2)", () => {
  const small: QuotaPolicy = {
    provider: "motn", hardLimit: 12, planningLimit: 10, provisionalLimit: 3, maxUnitsPerReservation: 5,
  };

  it("no call starts within the blackout before the period ends (database clock)", async () => {
    const ctx = await openContext(db());
    const r = await reserve(deps(), ctx, small, "p1", 1, "normal");
    if (!r.ok) throw new Error();
    const endingSoon = { key: "p1", endsAt: ctx.start + 30 * 60 * 1000 }; // 30 min left, blackout is 60
    expect(await markDispatched(db(), ctx, r.reservationId, endingSoon)).toBe(false);
    expect(await markDispatched(db(), ctx, r.reservationId, { key: "p1", endsAt: ctx.start + 2 * 60 * 60 * 1000 })).toBe(true);
  });

  it("monthly periods have exact bounds and refuse anchor days that some months lack", () => {
    expect(monthlyPeriod(Date.UTC(2027, 1, 20), 28)).toEqual({
      key: "2027-01@28", startsAt: Date.UTC(2027, 0, 28), endsAt: Date.UTC(2027, 1, 28),
    });
    expect(monthlyPeriod(Date.UTC(2026, 11, 31), 1).endsAt).toBe(Date.UTC(2027, 0, 1));
    expect(() => monthlyPeriod(0, 31)).toThrow(/anchor/);
  });

  it("an overrun is charged in full, re-checkpointed, and alerted; admission then stops", async () => {
    const ctx = await openContext(db());
    const r = await reserve(deps(), ctx, small, "p1", 2, "normal");
    if (!r.ok) throw new Error();
    await markDispatched(db(), ctx, r.reservationId, P1);
    expect(await commit(deps(), ctx, r.reservationId, 11)).toBe(true); // provider charged 11, not 2
    expect(await bucket()).toMatchObject({ used: 11, reserved: 0 });
    const cp = await journal().prepare(`SELECT used_high_water FROM quota_checkpoints`).first<{ used_high_water: number }>();
    expect(cp!.used_high_water).toBe(11);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'quota_overrun:motn' AND severity = 'warning'`)).toBe(1);
    expect(await reserve(deps(), ctx, small, "p1", 1, "normal")).toEqual({ ok: false, reason: "quota_exhausted" });
  });

  it("an overrun to the hard limit is critical", async () => {
    const ctx = await openContext(db());
    const r = await reserve(deps(), ctx, small, "p1", 1, "normal");
    if (!r.ok) throw new Error();
    await markDispatched(db(), ctx, r.reservationId, P1);
    await commit(deps(), ctx, r.reservationId, 12);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'quota_overrun:motn' AND severity = 'critical'`)).toBe(1);
  });
});

describe("backoff and ordering (F7, L8)", () => {
  it("a priority request during outage backoff doesn't move due_at before backoff_until (P1-38)", async () => {
    const ctx = await openContext(db());
    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 0 });
    const [item] = await claimWork(db(), ctx, "k", 1);
    expect(await failWork(db(), ctx, item!.id, "http_503")).toBe("retry");
    const before = await db().prepare(`SELECT due_at, backoff_until FROM work_items`).first<{ due_at: number; backoff_until: number }>();
    expect(before!.backoff_until).toBe(before!.due_at);
    await requestWork(db(), ctx, { kind: "k", showId: 1, dueAt: 0, priority: 9 });
    expect(await count(`SELECT due_at FROM work_items`)).toBe(before!.due_at);
    expect(await claimWork(db(), ctx, "k", 1)).toHaveLength(0);
  });

  it("claims take the highest priority first", async () => {
    const ctx = await openContext(db());
    for (let show = 1; show <= 5; show++) {
      await requestWork(db(), ctx, { kind: "k", showId: show, dueAt: show, priority: show === 4 ? 10 : 0 });
    }
    const [first] = await claimWork(db(), ctx, "k", 1);
    expect(first!.show_id).toBe(4);
  });
});

describe("global counters (design §7.2)", () => {
  it("concurrent increments admit exactly the limit (P1-25)", async () => {
    const ctx = await openContext(db());
    const results = await Promise.all(
      Array.from({ length: 40 }, () => increment(db(), ctx, "registrations", 3_600_000, 25)),
    );
    expect(results.filter((r) => r.admitted)).toHaveLength(25);
    const refused = results.find((r) => !r.admitted);
    expect(refused && !refused.admitted && refused.retryAfterS).toBeGreaterThan(0);
  });
});
