// One MotN account: activation, headers, corrections and restores (#26 §4.6, §4.7).

import { describe, expect, it } from "vitest";
import { openContext } from "../src/db/guarded";
import { getFlags } from "../src/config";
import { resolvePending } from "../src/journal";
import { applyHeaders } from "../src/motn/quota";
import type { MotnResult } from "../src/motn/client";
import { commit, markDispatched, monthlyPeriod, motnPolicy, reserve } from "../src/quota";
import { runOwnerRequests } from "../src/security/owner-requests";
import { checkpointSelect } from "../scripts/restore/checkpoints.mjs";
import { apiEnv } from "./api";
import { count, db, failingOn, faulty, journal, restoreSnapshot, setFlag, takeSnapshot, useFreshDatabases } from "./helpers";
import { activate, anchorDay, bucket, checkpoint, owner, period, state, switchMotn } from "./motn-world";
import { runSqlFile } from "./sqlfiles";

useFreshDatabases();

const deps = () => ({ db: db(), journal: journal() });
const take = async (cls: "normal" | "provisional" = "normal", from = deps()) => {
  const ctx = await openContext(db());
  const r = await reserve(from, ctx, motnPolicy(await getFlags(db())), period().key, 1, cls);
  return r.ok ? r.reservationId : r.reason;
};
/** A whole call, without its reply's headers. */
const spend = async (cls: "normal" | "provisional" = "normal") => {
  const ctx = await openContext(db());
  const id = await take(cls);
  if (!id.includes("-")) return id;
  expect(await markDispatched(db(), ctx, id, period())).toBe(true);
  expect(await commit(deps(), ctx, id)).toBe(true);
  return "spent";
};
const answer = (quota: Partial<{ granted: number | null; used: number | null; resetAt: number | null }> = {}, rest: object = { ok: true, value: 1 }) =>
  ({ ...rest, quota: { granted: 1000, used: 0, resetAt: period().endsAt, ...quota } }) as MotnResult<unknown>;
const apply = async (result: MotnResult<unknown>, from = deps(), p = period()) => applyHeaders(from, await openContext(db()), p, 1000, result);
const alerts = async () => (await db().prepare(`SELECT key FROM alerts WHERE state = 'open' ORDER BY key`).all<{ key: string }>()).results.map((r) => r.key);
const correct = (used: number, periodKey = period().key, id?: string) => owner("quota_corrected", "provider:motn", { periodKey, used }, id);
/** Runbook step 6. `counts`: only the part that restores the counts. */
const step6 = async (part: "all" | "counts" = "all") => {
  if (part === "all") await runSqlFile(db(), "step6-motn.sql");
  const cps = await journal().prepare(`SELECT * FROM quota_checkpoints`).all<Record<string, unknown>>();
  await runSqlFile(db(), "step6-main.sql", { checkpoints: checkpointSelect(cps.results) });
};
/** What motn-handover.sh restored does. */
const confirmRestored = async (used: number) => {
  await switchMotn(false);
  const result = await owner("motn_activated", "provider:motn", { periodKey: period().key, used, restored: true });
  return result === "done" ? switchMotn(true) : result;
};
/** Active, confirmed, with `n` units used. */
async function active(n = 0) {
  expect(await activate(n)).toBe("done");
  await apply(answer({ used: n }));
}

describe("holding the account (P3-77, P3-92, P3-119)", () => {
  it("a backend that was never activated can't be switched on or call", async () => {
    await setFlag("motn_cycle_anchor_day", String(anchorDay));
    expect(await switchMotn(true)).toBe("refused: not_activated");
    await setFlag("motn_enabled", "1");
    expect(await take()).toBe("not_active");
  });

  it("the first activation starts from the dashboard's figure; giving up the account stops everything", async () => {
    expect(await activate(47)).toBe("done");
    expect(await bucket()).toMatchObject({ used: 47, provisional_used: 0, provider_used_seen: 47, correction_epoch: 1 });
    expect(await checkpoint()).toMatchObject({ used_high_water: 47, provisional_high_water: 0, correction_epoch: 1 });
    expect(await owner("motn_deactivated", "provider:motn")).toBe("refused: motn_is_on");
    await switchMotn(false);
    expect(await owner("motn_deactivated", "provider:motn")).toBe("done");
    expect(await switchMotn(true)).toBe("refused: not_activated");
  });

  it("a handover carries both counts; without a record provisional counts as used up", async () => {
    const record = { periodKey: period().key, used: 300, provisional: 60 };
    expect(await activate(280, { record })).toBe("done");
    expect(await bucket()).toMatchObject({ used: 300, provisional_used: 60 });
    await switchMotn(false);
    await owner("motn_deactivated", "provider:motn");
    expect(await activate(310, { record: null })).toBe("done");
    expect(await bucket()).toMatchObject({ used: 310, provisional_used: 80, correction_epoch: 2 });
    expect(await take("provisional")).toBe("provisional_exhausted");
    expect(await take()).toContain("-");
  });

  it("a record from an earlier period adds nothing; another period or a second activation is refused", async () => {
    const old = monthlyPeriod(period().startsAt - 1, anchorDay).key;
    await setFlag("motn_cycle_anchor_day", String(anchorDay));
    expect(await owner("motn_activated", "provider:motn", { periodKey: old, used: 1, first: true })).toBe("refused: not_the_current_period");
    expect(await activate(5, { record: { periodKey: old, used: 700, provisional: 70 } })).toBe("done");
    expect(await bucket()).toMatchObject({ used: 5, provisional_used: 0 });
    await switchMotn(false);
    expect(await activate(5)).toBe("refused: already_activated");
  });

  it("the billing day can't change while the account is here", async () => {
    await active();
    expect(await owner("config_set", "config:motn_cycle_anchor_day", { value: "9" })).toBe("refused: motn_active");
    expect(await owner("config_set", "config:motn_cycle_anchor_day", { value: "31" })).toBe("refused: bad_config");
  });

  it("an import interrupted before the journal's checkpoint keeps MotN off until the resolver finishes it", async () => {
    await setFlag("motn_cycle_anchor_day", String(anchorDay));
    await interrupted("motn_activated", { periodKey: period().key, used: 12, first: true });
    expect(await bucket()).toMatchObject({ used: 12, correction_epoch: 1 });
    expect(await checkpoint()).toBeNull();
    expect(await switchMotn(true)).toBe("refused: correction_unresolved");
    await finishPending();
    expect(await checkpoint()).toMatchObject({ used_high_water: 12, correction_epoch: 1 });
    expect(await switchMotn(true)).toBe("done");
  });
});

/** Runs an owner request whose main batch commits, then "crashes". */
async function interrupted(action: string, args: object) {
  await runSqlFile(journal(), "owner-request.sql", {
    request_id: crypto.randomUUID(), op_id: crypto.randomUUID(), action, subject: "provider:motn", args_json: JSON.stringify(args),
  });
  const crashing = faulty(db(), { fault: () => "timeout_after_commit" });
  await runOwnerRequests({ ...apiEnv(), DB: crashing }).catch(() => undefined);
  expect(await journal().prepare(`SELECT COUNT(*) AS n FROM journal WHERE outcome = 'pending'`).first()).toEqual({ n: 1 });
}
async function finishPending() {
  await journal().prepare(`UPDATE journal SET deadline = 0 WHERE outcome = 'pending'`).run();
  await resolvePending(journal(), db());
}

describe("a period's first call (P3-109, P3-119)", () => {
  it("goes alone until its reply confirms the reset date", async () => {
    await activate();
    const first = await take();
    expect(first).toContain("-");
    expect(await take()).toBe("period_unconfirmed");
    const ctx = await openContext(db());
    await markDispatched(db(), ctx, first, period());
    await commit(deps(), ctx, first);
    expect(await apply(answer({ used: 1 }))).toBe(true);
    expect([await spend(), await spend()]).toEqual(["spent", "spent"]);
  });

  it("a reply without a valid reset date stops everything until the owner switches MotN on again", async () => {
    await activate();
    await spend();
    expect(await apply(answer({ resetAt: null }))).toBe(false);
    expect(await take()).toBe("not_active");
    expect(await alerts()).toEqual(["motn_stopped:reset_unconfirmed"]);
    await switchMotn(false);
    expect(await switchMotn(true)).toBe("done");
    expect(await alerts()).toEqual([]);
    expect(await spend()).toBe("spent");
  });

  it("no reply at all may be tried again, one at a time and five times", async () => {
    await activate();
    for (let i = 0; i < 5; i++) expect(await spend()).toBe("spent");
    expect(await take()).toBe("period_unconfirmed");
  });

  it("a new period starts from zero without the owner, and again alone", async () => {
    await active(500);
    const ctx = await openContext(db());
    const next = monthlyPeriod(period().endsAt + 1, anchorDay).key;
    const policy = motnPolicy(await getFlags(db()));
    expect((await reserve(deps(), ctx, policy, next, 1, "normal")).ok).toBe(true);
    expect(await reserve(deps(), ctx, policy, next, 1, "normal")).toEqual({ ok: false, reason: "period_unconfirmed" });
    expect(await count(`SELECT used + reserved FROM quota_buckets WHERE period_key = ?`, next)).toBe(1);
  });
});

describe("quota headers (P3-44, P3-54, P3-94, P3-95)", () => {
  it("a higher count is raised in both databases; a lower one changes nothing", async () => {
    await active(10);
    await apply(answer({ used: 25 }));
    expect(await bucket()).toMatchObject({ used: 25, provider_used_seen: 25 });
    expect(await checkpoint()).toMatchObject({ used_high_water: 25, provider_used_seen: 25 });
    expect(await apply(answer({ used: 3 }))).toBe(true);
    expect((await bucket())!.used).toBe(25);
    expect(await take()).toContain("-");
  });

  it("if the main write fails, the next reservation raises it first, or refuses", async () => {
    await active(10);
    const ctx = await openContext(db());
    const failing = { journal: journal(), db: faulty(db(), { fault: (i) => (i >= 1 ? "error" : undefined) }) };
    expect(await applyHeaders(failing, ctx, period(), 1000, answer({ used: 90 }))).toBe(false);
    expect([(await bucket())!.used, (await checkpoint())!.provider_used_seen]).toEqual([10, 90]);
    await expect(take("normal", { journal: journal(), db: faulty(db(), { fault: () => "error" }) })).rejects.toThrow();
    expect((await bucket())!.reserved).toBe(0);
    expect(await take()).toContain("-");
    expect(await bucket()).toMatchObject({ used: 90, reserved: 1 });
  });

  it("if the journal write fails, nothing may be called until the count is in the journal", async () => {
    await active(10);
    const down = new Proxy(journal(), { get: () => () => { throw new Error("D1_ERROR: injected"); } }) as D1Database;
    const failing = { db: db(), journal: down };
    expect(await apply(answer({ used: 900 }), failing)).toBe(false);
    expect([await bucket(), await checkpoint()]).toMatchObject([{ used: 10, unsaved_used: 900 }, { provider_used_seen: 10 }]);
    expect(await alerts()).toContain("quota_count_not_saved:motn");
    expect(await take("normal", failing)).toBe("journal_refused");
    const readOnly = new Proxy(journal(), { get(obj, prop) {
      const v = Reflect.get(obj, prop);
      if (prop === "prepare") return (sql: string) => { if (!sql.trim().startsWith("SELECT")) throw new Error("D1_ERROR: injected"); return obj.prepare(sql); };
      return typeof v === "function" ? v.bind(obj) : v;
    } }) as D1Database;
    expect(await take("normal", { db: db(), journal: readOnly })).toBe("count_not_saved");
    // Saved first, then judged by the true count.
    expect(await take()).toBe("quota_exhausted");
    expect([await bucket(), await checkpoint()]).toMatchObject([{ used: 900, unsaved_used: null, reserved: 0 }, { provider_used_seen: 900 }]);
    expect(await alerts()).not.toContain("quota_count_not_saved:motn");
  });

  it("if neither database could be written, or the Worker died, the next call waits an hour", async () => {
    await active(10);
    const ctx = await openContext(db());
    const policy = motnPolicy(await getFlags(db()));
    const id = await take();
    expect(await markDispatched(db(), ctx, id, period(), 0, { policy, onlyIf: "1" })).toBe(true);
    await commit(deps(), ctx, id);
    expect(await take()).toBe("count_not_saved");
    await db().prepare(`UPDATE quota_buckets SET reading_since = reading_since - 3601000`).run();
    const next = await take();
    expect(next).toContain("-");
    expect(await markDispatched(db(), ctx, next, period(), 0, { policy, onlyIf: "1" })).toBe(true);
    await commit(deps(), ctx, next);
    expect(await apply(answer({ used: 12 }))).toBe(true);
    expect([(await bucket())!.reading_since, (await take()).includes("-")]).toEqual([null, true]);
  });

  it("after an unread reply, only a valid count for this period ends the wait", async () => {
    await active(10);
    const ctx = await openContext(db());
    const policy = motnPolicy(await getFlags(db()));
    const call = async () => {
      const id = await take();
      expect(id).toContain("-");
      expect(await markDispatched(db(), ctx, id, period(), 0, { policy, onlyIf: "1" })).toBe(true);
      await commit(deps(), ctx, id);
    };
    const hourLater = () => db().prepare(`UPDATE quota_buckets SET reading_since = reading_since - 3601000`).run();
    await call(); // the Worker dies here
    const useless: MotnResult<unknown>[] = [
      answer({ used: null }), { ok: false, scope: "provider", code: "timeout", quota: null }, answer({ used: 60, resetAt: null }),
    ];
    for (const reply of useless) {
      await hourLater();
      await call();
      expect(await apply(reply)).toBe(false);
      expect(await take()).toBe("count_not_saved");
      expect(await alerts()).toEqual(["quota_count_not_saved:motn"]);
    }
    await hourLater();
    await call();
    expect(await apply(answer({ used: 14 }))).toBe(true);
    expect(await bucket()).toMatchObject({ reading_since: null, recovering: 0, used: 15 });
    expect(await alerts()).toEqual([]);
    // In normal operation a reply without a count is only a missing header.
    await call();
    expect(await apply(answer({ used: null }))).toBe(true);
    expect(await take()).toContain("-");
  });

  it("a stop keeps a higher count from the same reply, so MotN can't come back with too low a one", async () => {
    const stops: [string, MotnResult<unknown>][] = [
      ["granted_lower", answer({ granted: 500, used: 300 })],
      ["key_refused", answer({ used: 300 }, { ok: false, scope: "stop", code: "http_403" })],
      ["headers_missing", answer({ granted: null, used: 300 })],
    ];
    await active(10);
    for (const [i, [reason, reply]] of stops.entries()) {
      const used = 300 + i;
      reply.quota!.used = used;
      if (reason === "headers_missing") await db().prepare(`UPDATE provider_state SET bad_headers = 2 WHERE provider = 'motn'`).run();
      expect(await apply(reply)).toBe(false);
      expect((await state())!.stopped_reason).toBe(reason);
      expect([(await bucket())!.used, (await checkpoint())!.provider_used_seen]).toEqual([used, used]);
      await switchMotn(false);
      expect(await switchMotn(true)).toBe("done");
    }
  });

  it("a failed count write doesn't keep a stop from being recorded", async () => {
    await active(10);
    const once = { journal: journal(), db: faulty(db(), { fault: (i) => (i === 1 ? "error" : undefined) }) };
    expect(await apply(answer({ granted: 500, used: 300 }), once)).toBe(false);
    expect([(await state())!.stopped_reason, (await checkpoint())!.provider_used_seen]).toEqual(["granted_lower", 300]);
    await switchMotn(false);
    await switchMotn(true);
    expect(await take()).toContain("-"); // the journal has it
    expect((await bucket())!.used).toBe(300);
  });

  it("a stop while the journal is down keeps the count as unsaved", async () => {
    await active(10);
    const down = new Proxy(journal(), { get: () => () => { throw new Error("D1_ERROR: injected"); } }) as D1Database;
    expect(await apply(answer({ granted: 500, used: 300 }), { db: db(), journal: down })).toBe(false);
    expect([(await state())!.stopped_reason, (await bucket())!.unsaved_used]).toEqual(["granted_lower", 300]);
    await switchMotn(false);
    await switchMotn(true);
    expect(await take()).toContain("-");
    expect((await bucket())!.used).toBe(300);
  });

  it("a restored unsaved count that the journal already has doesn't keep MotN off", async () => {
    await active(10);
    await db().prepare(`UPDATE quota_buckets SET unsaved_used = 53`).run();
    await journal().prepare(`UPDATE quota_checkpoints SET provider_used_seen = 53, used_high_water = 53`).run();
    await step6("counts");
    expect(await take()).toContain("-");
    expect(await bucket()).toMatchObject({ used: 53, provider_used_seen: 53, unsaved_used: null });
  });

  it("quota-correct can't go below a count that isn't saved yet", async () => {
    await active(10);
    await db().prepare(`UPDATE quota_buckets SET used = 40, unsaved_used = 30`).run();
    await switchMotn(false);
    expect(await correct(20)).toBe("refused: lower_than_provider");
    expect(await correct(30)).toBe("done");
    expect(await bucket()).toMatchObject({ used: 30, unsaved_used: null });
  });

  it("granted lower or a different reset date stops calls; granted higher is only logged", async () => {
    await active();
    expect(await apply(answer({ granted: 5000 }))).toBe(true);
    expect((await bucket())!.hard_limit).toBe(1000);
    expect(await apply(answer({ granted: 500 }))).toBe(false);
    expect((await state())!.stopped_reason).toBe("granted_lower");
    await switchMotn(false);
    await switchMotn(true);
    expect(await apply(answer({ resetAt: period().endsAt - 86_400_000, used: 700 }))).toBe(false);
    expect((await state())!.stopped_reason).toBe("reset_mismatch");
    expect((await bucket())!.used).toBe(0); // a count of unknown meaning isn't used
  });

  it("missing or malformed headers: used without them twice, stopped at the third; a good one starts over", async () => {
    await active();
    for (const bad of [{ granted: null }, { used: null }]) expect(await apply(answer(bad))).toBe(true);
    expect(await apply(answer())).toBe(true);
    for (const bad of [{ resetAt: null }, { granted: null }]) expect(await apply(answer(bad))).toBe(true);
    expect(await apply(answer({ used: null }, { ok: false, scope: "show", code: "not_found" }))).toBe(false);
    expect(await alerts()).toEqual(["motn_stopped:headers_missing"]);
  });

  it("missing on an outage is expected; a refused key stops calls", async () => {
    await active();
    const none = { quota: null };
    for (let i = 0; i < 4; i++) expect(await apply({ ok: false, scope: "provider", code: "http_503", ...none })).toBe(true);
    expect(await apply({ ok: false, scope: "stop", code: "http_401", ...none })).toBe(false);
    expect(await take()).toBe("not_active");
  });

  it("a late reply from the old period leaves the new one alone (P3-71)", async () => {
    await active(3);
    const old = monthlyPeriod(period().startsAt - 1, anchorDay);
    await db().prepare(`INSERT INTO quota_buckets (provider, period_key, hard_limit, planning_limit, provisional_limit, used) VALUES ('motn', ?, 1000, 800, 80, 940)`).bind(old.key).run();
    expect(await apply(answer({ used: 950, resetAt: old.endsAt }), deps(), old)).toBe(true);
    expect((await bucket())!.used).toBe(3);
  });

  it("use that our calls don't explain adds up over the day and alerts above 20 (P3-77)", async () => {
    await active(10);
    await spend();
    await apply(answer({ used: 11 })); // ours
    expect(await count(`SELECT COUNT(*) FROM counters WHERE name = 'motn_unexplained'`)).toBe(0);
    await apply(answer({ used: 23 }));
    expect(await alerts()).toEqual([]);
    await spend();
    await apply(answer({ used: 33 }));
    expect(await alerts()).toEqual(["motn_unexplained_use"]);
    expect(await count(`SELECT count FROM counters WHERE name = 'motn_unexplained'`)).toBe(21);
  });
});

describe("limits (P3-72, P3-78)", () => {
  it("two runs at once with one unit left make one call", async () => {
    await active(799);
    const got = await Promise.all([take(), take()]);
    expect(got.filter((r) => r.includes("-"))).toHaveLength(1);
    expect(got).toContain("quota_exhausted");
  });

  it("limits stay in order, apply at once and count provisional use against both", async () => {
    await active(10);
    const limits = (hard: number, planning: number, provisional: number) => owner("motn_limits", "provider:motn", { hard, planning, provisional });
    expect(await limits(1000, 800, 801)).toBe("refused: limits_out_of_order");
    expect(await limits(700, 800, 80)).toBe("refused: limits_out_of_order");
    expect(await limits(1000, 12, 1)).toBe("done");
    expect([await spend("provisional"), await spend("provisional"), await spend(), await spend()]).toEqual(["spent", "provisional_exhausted", "spent", "quota_exhausted"]);
    await setFlag("schema_version", "6");
    expect(motnPolicy(await getFlags(db()))).toMatchObject({ hardLimit: 1000, planningLimit: 12, provisionalLimit: 1 });
  });
});

describe("quota-correct (P3-45, P3-51 to P3-53, P3-93)", () => {
  it("is refused with MotN on, an open call, another period, upwards or below MotN's own count", async () => {
    await active(10);
    await spend();
    await apply(answer({ used: 8 }));
    await apply(answer({ used: 11 }));
    await spend();
    expect(await correct(11)).toBe("refused: motn_is_on");
    const open = await take();
    await switchMotn(false);
    expect(await correct(11)).toBe("refused: reservation_open");
    await db().prepare(`UPDATE quota_reservations SET state = 'released' WHERE id = ?`).bind(open).run();
    await db().prepare(`UPDATE quota_buckets SET reserved = 0`).run();
    expect(await correct(11, monthlyPeriod(period().startsAt - 1, anchorDay).key)).toBe("refused: not_the_current_period");
    expect(await correct(13)).toBe("refused: higher_than_recorded");
    expect(await correct(10)).toBe("refused: lower_than_provider");
    expect((await bucket())!.used).toBe(12);
    expect(await correct(11)).toBe("done");
    expect([(await bucket())!.used, (await checkpoint())!.used_high_water]).toEqual([11, 11]);
  });

  /** 40 counted, of which MotN counts 5. */
  async function overcounted() {
    await active(5);
    await db().prepare(`UPDATE quota_buckets SET used = 40`).run();
    await spend();
    await switchMotn(false);
  }

  it("sent twice with one request ID, it applies once", async () => {
    await overcounted();
    const id = crypto.randomUUID();
    expect(await correct(6, period().key, id)).toBe("done");
    expect(await correct(6, period().key, id)).toBe("done");
    expect((await bucket())!.correction_epoch).toBe(2);
  });

  it("survives a restore to before it, with the calls made since", async () => {
    await overcounted();
    const before = await takeSnapshot(db());
    await correct(6);
    await switchMotn(true);
    await apply(answer({ used: 6 }));
    await spend();
    await spend();
    await restoreSnapshot(db(), before);
    expect((await bucket())!.used).toBe(41);
    await step6();
    expect(await bucket()).toMatchObject({ used: 8, correction_epoch: 2 });
    // The replayed action doesn't lower it a second time.
    expect(await count(`SELECT used FROM quota_buckets`)).toBe(8);
  });

  it("interrupted before the main write: nothing changed", async () => {
    await overcounted();
    await runSqlFile(journal(), "owner-request.sql", { request_id: crypto.randomUUID(), op_id: crypto.randomUUID(), action: "quota_corrected",
      subject: "provider:motn", args_json: JSON.stringify({ periodKey: period().key, used: 6 }) });
    await runOwnerRequests({ ...apiEnv(), DB: faulty(db(), { fault: () => "error" }) }).catch(() => undefined);
    expect([(await bucket())!.used, (await checkpoint())!.used_high_water]).toEqual([41, 41]);
    expect(await switchMotn(true)).toBe("refused: correction_unresolved"); // still pending in the journal
    await finishPending();
    expect(await switchMotn(true)).toBe("done");
    expect(await take()).toContain("-");
  });

  it("interrupted between the databases: no switching on, no reservation, then the resolver finishes", async () => {
    await overcounted();
    await interrupted("quota_corrected", { periodKey: period().key, used: 6 });
    expect([(await bucket())!.used, (await checkpoint())!.used_high_water]).toEqual([6, 41]);
    expect(await switchMotn(true)).toBe("refused: correction_unresolved");
    await setFlag("motn_enabled", "1"); // whatever the switch says
    expect(await take()).toBe("correction_unresolved");
    await finishPending();
    expect(await checkpoint()).toMatchObject({ used_high_water: 6, correction_epoch: 2 });
    expect(await take()).toContain("-");
  });

  it("a restore between the two writes loses the correction: too high, never too low, and calls can go on", async () => {
    await overcounted();
    await interrupted("quota_corrected", { periodKey: period().key, used: 6 });
    await journal().prepare(`UPDATE journal SET outcome = 'uncertain' WHERE outcome = 'pending'`).run();
    await step6(); // the restored database still has the new epoch
    expect(await bucket()).toMatchObject({ used: 41, correction_epoch: 1 });
    await journal().prepare(`UPDATE journal SET reviewed_at = 1 WHERE outcome = 'uncertain'`).run();
    expect(await confirmRestored(6)).toBe("done");
    expect((await bucket())!.used).toBe(41);
    expect(await take()).toContain("-");
  });
});

describe("restore with a year of periods (independent review)", () => {
  it("step 6 takes any number of checkpoints", async () => {
    await active(5);
    for (let m = 1; m <= 12; m++) {
      await journal().prepare(
        `INSERT INTO quota_checkpoints (provider, period_key, used_high_water, provisional_high_water, hard_limit, planning_limit, provisional_limit, at)
         VALUES ('motn', ?, ?, 0, 1000, 800, 80, 1)`,
      ).bind(`2025-${String(m).padStart(2, "0")}@1`, m).run();
    }
    await step6();
    expect(await count(`SELECT SUM(used) FROM quota_buckets WHERE period_key LIKE '2025-%'`)).toBe(78);
    expect((await bucket())!.used).toBe(5);
  });
});

describe("a failed side write never keeps a stop from being recorded (ChatGPT, 3b review 3, P1)", () => {
  const replies: [string, () => MotnResult<unknown>][] = [
    ["granted_lower", () => answer({ granted: 500, used: 300 })],
    ["key_refused", () => answer({ used: 300 }, { ok: false, scope: "stop", code: "http_403" })],
    ["reset_mismatch", () => answer({ used: 300, resetAt: period().endsAt + 86_400_000 })],
    ["headers_missing", () => answer({ granted: null, used: 300 })],
    ["reset_unconfirmed", () => answer({ used: 300, resetAt: null })],
  ];
  /** A call as the runner makes it, up to its reply. */
  async function call() {
    const ctx = await openContext(db());
    const id = await take();
    const last = { policy: motnPolicy(await getFlags(db())), onlyIf: "1" };
    if (!id.includes("-") || !(await markDispatched(db(), ctx, id, period(), 0, last))) throw new Error("no call");
    await commit(deps(), ctx, id);
  }
  // Every write beside the stop itself.
  const writes: [string, RegExp][] = [
    ["the unexplained-use counter", /INSERT INTO counters/],
    ["every alert that opens", /INSERT INTO alerts/],
    ["every alert that is resolved", /UPDATE alerts/],
    ["the missing-header count", /SET bad_headers = \?/],
    ["the reply's end", /reading_since = NULL/],
    ["the count", /unsaved_used/],
  ];
  it.each(writes)("%s fails", async (_name, sql) => {
    await active(10);
    for (const [reason, reply] of replies) {
      await db().batch([
        db().prepare(`UPDATE provider_state SET stopped_reason = NULL, bad_headers = 2 WHERE provider = 'motn'`),
        db().prepare(`UPDATE quota_buckets SET confirmed_at = ${reason === "reset_unconfirmed" ? "NULL" : "1"}, used = 10, provider_used_seen = 10, unsaved_used = NULL`),
        db().prepare(`DELETE FROM alerts`),
      ]);
      const broken = failingOn(db(), sql);
      expect([reason, await apply(reply(), { db: broken, journal: journal() })]).toEqual([reason, false]);
      expect([reason, (await state())!.stopped_reason]).toEqual([reason, reason]);
      expect(await take()).toBe("not_active");
    }
  });

  it("each of these writes is really reached, and fails, for at least one reply", async () => {
    await active(10);
    for (const [name, sql] of writes) {
      let failed = 0;
      for (const [, reply] of [...replies, ["fine", () => answer({ used: 300 })] as const]) {
        await db().prepare(`UPDATE provider_state SET stopped_reason = NULL WHERE provider = 'motn'`).run();
        await db().prepare(`UPDATE quota_buckets SET provider_used_seen = 10, used = 10`).run();
        const broken = failingOn(db(), sql);
        await apply(reply(), { db: broken, journal: journal() });
        failed += broken.failed;
      }
      expect([name, failed > 0]).toEqual([name, true]);
    }
  });

  it("the stop itself fails twice: tried again. It fails each time: the reply counts as unread, so no call is made", async () => {
    await active(10);
    expect(await apply(answer({ granted: 500 }), { db: failingOn(db(), /SET stopped_reason = \?/, 2), journal: journal() })).toBe(false);
    expect((await state())!.stopped_reason).toBe("granted_lower");
    await switchMotn(false);
    await switchMotn(true);

    await call();
    expect(await apply(answer({ granted: 500 }), { db: failingOn(db(), /SET stopped_reason = \?/), journal: journal() })).toBe(false);
    expect((await state())!.stopped_reason).toBeNull();
    expect((await bucket())!.reading_since).not.toBeNull();
    await expect(call()).rejects.toThrow("no call");
    expect(await alerts()).toContain("motn_stopped:granted_lower");
  });

  it("the state can't be read: the reply counts as unread", async () => {
    await active(10);
    await call();
    expect(await apply(answer({ used: 11 }), { db: failingOn(db(), /SELECT bad_headers FROM/), journal: journal() })).toBe(false);
    expect(await bucket()).toMatchObject({ used: 11 });
    expect((await bucket())!.reading_since).not.toBeNull();
  });
});

describe("after a restore MotN waits for the owner (ChatGPT, 3b review 3, P2)", () => {
  /** Whatever the switches say, nothing is called. */
  async function staysOff() {
    expect(await take()).not.toContain("-");
    await setFlag("motn_enabled", "1");
    expect(await take()).toBe("not_active");
    await switchMotn(false);
    expect(await switchMotn(true)).toBe("refused: not_activated");
    for (const args of [{ first: true }, {}, { record: { periodKey: period().key, used: 10, provisional: 0 } }]) {
      expect(await owner("motn_activated", "provider:motn", { periodKey: period().key, used: 10, ...args })).toBe("refused: waits_after_restore");
    }
    expect(await take()).not.toContain("-");
    expect(await alerts()).toContain("motn_waits_after_restore");
  }

  it("a higher count that only the lost database had can't be forgotten silently", async () => {
    await active(10);
    const since = (await state())!.activated_at;
    const before = await takeSnapshot(db());
    const down = new Proxy(journal(), { get: () => () => { throw new Error("D1_ERROR: injected"); } }) as D1Database;
    expect(await apply(answer({ used: 790 }), { db: db(), journal: down })).toBe(false);
    expect((await bucket())!.unsaved_used).toBe(790);

    await restoreSnapshot(db(), before);
    await step6();
    // Both databases now say 10. MotN says 790.
    expect([(await bucket())!.used, (await bucket())!.unsaved_used, (await checkpoint())!.used_high_water]).toEqual([10, null, 10]);
    await staysOff();
    await step6(); // run again
    await staysOff();

    expect(await confirmRestored(790)).toBe("done");
    expect([(await bucket())!.used, (await checkpoint())!.used_high_water]).toEqual([790, 790]);
    // The account was here all along: seasons released since are still news.
    expect(await state()).toMatchObject({ activated_at: since, restored_activation: null, stopped_reason: null });
    expect(await alerts()).not.toContain("motn_waits_after_restore");
    // One call goes alone until its reply confirms the reset date.
    expect(await take()).toContain("-");
    expect(await take()).toBe("period_unconfirmed");
  });

  it("a stop that the restore undid doesn't let calls go on", async () => {
    await active(10);
    const before = await takeSnapshot(db());
    expect(await apply(answer({ granted: 500, used: 11 }))).toBe(false);
    await restoreSnapshot(db(), before);
    expect((await state())!.stopped_reason).toBeNull();
    await step6();
    await staysOff();
  });

  it("a figure below the known count doesn't lower it", async () => {
    await active(10);
    await apply(answer({ used: 60 }));
    await step6();
    expect(await confirmRestored(20)).toBe("done");
    expect((await bucket())!.used).toBe(60);
  });

  it("only after a restore, and only where the account was; giving it up ends the wait", async () => {
    await setFlag("motn_cycle_anchor_day", String(anchorDay));
    await step6();
    expect(await alerts()).toEqual([]);
    expect(await confirmRestored(5)).toBe("refused: not_restored");
    await active(10);
    await step6();
    await switchMotn(false);
    expect(await owner("motn_deactivated", "provider:motn")).toBe("done");
    expect(await alerts()).not.toContain("motn_waits_after_restore");
    expect(await confirmRestored(10)).toBe("refused: not_restored");
  });
});
