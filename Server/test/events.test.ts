import { describe, expect, it } from "vitest";
import { openContext } from "../src/db/guarded";
import { recordObservation, type Observation } from "../src/events";
import { claimWork, requestWork } from "../src/work";
import { count, db, faulty, useFreshDatabases } from "./helpers";

useFreshDatabases();

async function seedShow(id = 123) {
  await db().prepare(`INSERT INTO shows (id, validation, created_at) VALUES (?, 'valid', 0)`).bind(id).run();
}

const observation = (
  version: number,
  changes: Observation["changes"] = [],
  expectedRevision: number | null = null,
  snapshot: Record<string, unknown> = { status: "Running", version },
): Observation => ({
  showId: 123,
  provider: "tvmaze",
  observedVersion: version,
  expectedRevision,
  snapshot,
  complete: true,
  changes,
});

const seasonAnnounced = { eventKey: "season:123:S5:announced", kind: "season_announced", payload: { season: 5 } };

describe("recordObservation (design §4)", () => {
  it("commits snapshot, event and outbox row together (P1-1)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    expect(await recordObservation(db(), ctx, observation(1))).toMatchObject({ ok: true, applied: true, revision: 1 });
    const outcome = await recordObservation(db(), ctx, observation(2, [seasonAnnounced], 1));
    expect(outcome).toMatchObject({ ok: true, applied: true, revision: 2, newEvents: 1 });
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM outbox WHERE state = 'pending' AND kind = 'fanout'`)).toBe(1);
    expect(await count(`SELECT observed_version FROM provider_snapshots`)).toBe(2);
  });

  it("replay creates no new event or outbox row, even after the outbox row is purged (P1-2)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await recordObservation(db(), ctx, observation(2, [seasonAnnounced]));
    await db().prepare(`DELETE FROM outbox`).run();
    // Same keys, reclassified against the new revision with a newer version.
    const again = await recordObservation(db(), ctx, observation(3, [seasonAnnounced], 1));
    expect(again).toMatchObject({ ok: true, applied: true, newEvents: 0, newOutboxIds: [] });
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM outbox`)).toBe(0);
  });

  it("a D1 error writes nothing (P1-3)", async () => {
    await seedShow();
    const failing = faulty(db(), { fault: () => "error" });
    const ctx = await openContext(db());
    await expect(recordObservation(failing, ctx, observation(2, [seasonAnnounced]))).rejects.toThrow(/injected/);
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM outbox`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(0);
  });

  it("a timeout after commit is safe to retry: one event, one outbox row (P1-3a)", async () => {
    await seedShow();
    const flaky = faulty(db(), { fault: (i) => (i === 1 ? "timeout_after_commit" : undefined) });
    const ctx = await openContext(db());
    await expect(recordObservation(flaky, ctx, observation(2, [seasonAnnounced]))).rejects.toThrow(/timeout/);
    // The caller reloads after an unknown outcome and finds revision 1.
    expect(await recordObservation(flaky, ctx, observation(2, [seasonAnnounced]))).toEqual({ ok: false, reason: "conflict" });
    const retry = await recordObservation(flaky, ctx, observation(2, [seasonAnnounced], 1));
    expect(retry).toMatchObject({ ok: true, applied: false, newEvents: 0 });
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM outbox`)).toBe(1);
  });

  it("an incomplete response keeps last-known-good and records the error (P1-14)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await recordObservation(db(), ctx, observation(5));
    await recordObservation(db(), ctx, {
      showId: 123, provider: "tvmaze", observedVersion: 6, expectedRevision: 1, complete: false, errorCode: "http_429",
    });
    const row = await db().prepare(`SELECT observed_version, snapshot_json, last_error_code FROM provider_snapshots`)
      .first<{ observed_version: number; snapshot_json: string; last_error_code: string }>();
    expect(row).toMatchObject({ observed_version: 5, last_error_code: "http_429" });
    expect(JSON.parse(row!.snapshot_json).version).toBe(5);
  });

  it("an older provider version is ignored and creates no events (P1-15)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await recordObservation(db(), ctx, observation(9));
    const stale = await recordObservation(db(), ctx, observation(3, [seasonAnnounced], 1));
    expect(stale).toMatchObject({ ok: true, applied: false, newEvents: 0 });
    expect(await count(`SELECT observed_version FROM provider_snapshots`)).toBe(9);
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(0);
  });

  it("refuses an incomplete observation that carries changes", async () => {
    const ctx = await openContext(db());
    await expect(
      recordObservation(db(), ctx, {
        showId: 1, provider: "p", observedVersion: 1, expectedRevision: null, complete: false, changes: [seasonAnnounced],
      }),
    ).rejects.toThrow();
  });

  it("duplicate event keys in one observation are rejected before any write (P1-37, M1)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await expect(recordObservation(db(), ctx, observation(2, [seasonAnnounced, seasonAnnounced]))).rejects.toThrow(/Duplicate/);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(0);
  });

  it("two workers classifying against the same revision: the second writes nothing (P1-34, F5)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await recordObservation(db(), ctx, observation(1));
    const ended = { eventKey: "show:123:ended", kind: "ended", payload: {} };
    const a = await recordObservation(db(), ctx, observation(2, [seasonAnnounced], 1));
    const b = await recordObservation(db(), ctx, observation(3, [ended], 1)); // still thinks revision 1
    expect(a).toMatchObject({ ok: true, applied: true, newEvents: 1 });
    expect(b).toEqual({ ok: false, reason: "conflict" });
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(1);
    expect(await count(`SELECT observed_version FROM provider_snapshots`)).toBe(2);
    // A first observation also conflicts if another worker created the row.
    expect(await recordObservation(db(), ctx, observation(4, [ended], null))).toEqual({ ok: false, reason: "conflict" });
  });

  it("a worker that lost its work lease records nothing (P1-35, F5)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await requestWork(db(), ctx, { kind: "poll", showId: 123, dueAt: 0 });
    const [item] = await claimWork(db(), ctx, "poll", 1);
    const lease = { workItemId: item!.id };
    expect(await recordObservation(db(), ctx, { ...observation(1), lease })).toMatchObject({ ok: true, applied: true });
    // The lease expires and another runner takes the item.
    await db().prepare(`UPDATE work_items SET lease_until = 0`).run();
    await claimWork(db(), await openContext(db()), "poll", 1);
    const late = await recordObservation(db(), ctx, { ...observation(2, [seasonAnnounced], 1), lease });
    expect(late).toEqual({ ok: false, reason: "lease_lost" });
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(0);
    const failed = await recordObservation(db(), ctx, {
      showId: 123, provider: "tvmaze", observedVersion: 2, expectedRevision: 1, complete: false, lease,
    });
    expect(failed).toEqual({ ok: false, reason: "lease_lost" });
  });

  it("same version: identical payload changes nothing; a different payload is a correction (P1-36, F5)", async () => {
    await seedShow();
    const ctx = await openContext(db());
    await recordObservation(db(), ctx, observation(5));
    const same = await recordObservation(db(), ctx, observation(5, [seasonAnnounced], 1));
    expect(same).toMatchObject({ ok: true, applied: false, revision: 1, newEvents: 0 });
    const corrected = await recordObservation(db(), ctx,
      observation(5, [seasonAnnounced], 1, { status: "Running", version: 5, seasons: 5 }));
    expect(corrected).toMatchObject({ ok: true, applied: true, revision: 2, newEvents: 1 });
  });
});
