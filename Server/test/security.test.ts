// Phase 2 security operations: catalog idempotence (P2-31), uncertain rows
// (P2-6, P2-7), missing rows (P2-9), monitoring off (P2-33), owner requests
// (P2-30, P2-48, P2-57) and the replay job (P2-8, P2-67).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { openContext } from "../src/db/guarded";
import { runJournaled } from "../src/journal";
import { CATALOG, configTightens, effectStatements, type Payload } from "../src/security/catalog";
import { runOwnerRequests } from "../src/security/owner-requests";
import { runReplayJob } from "../src/security/replay";
import { apiEnv, Client } from "./api";
import { count, db, journal, setMaintenance, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { dumpTables, seedAssociations, seedClaim, seedInstallation, seedLink, seedToken } from "./world";

useFreshDatabases();

const uuid = () => crypto.randomUUID();
const statusOf = async (id: string) =>
  (await db().prepare(`SELECT status FROM installations WHERE id = ?`).bind(id).first<{ status: string }>())?.status;

/** One world with every kind of row a catalog effect touches. */
async function world() {
  const atid = "atid-x";
  const a = await seedInstallation({ atid });
  const b = await seedInstallation();
  const d = await seedInstallation();
  const s = await seedInstallation({ status: "suspended" });
  for (const i of [a, b, d]) await seedAssociations(i.installationId, [1, 2]);
  const ta = await seedToken(a.installationId);
  const tb = await seedToken(b.installationId);
  await seedToken(d.installationId);
  await seedLink("subscription", "S1", a.installationId);
  await seedLink("subscription", "S1", b.installationId, "displaced");
  await seedLink("subscription", "S1", d.installationId);
  const claim = await seedClaim({ atid });
  const claim2 = await seedClaim({ atid: "atid-y" });
  await db().prepare(`INSERT INTO link_displacements (id, entitlement_kind, entitlement_id, at) VALUES ('ld1', 'subscription', 'S1', 0)`).run();
  return { atid, a, b, d, s, ta, tb, claim, claim2 };
}

type World = Awaited<ReturnType<typeof world>>;

const PAYLOADS: Record<string, (w: World) => { subject: string; payload: Payload }> = {
  deleted: (w) => ({ subject: `inst:${w.d.installationId}`, payload: { installationId: w.d.installationId, verifier: "v".repeat(64), generation: 1 } }),
  purged: (w) => ({ subject: `inst:${w.d.installationId}`, payload: { installationId: w.d.installationId, generation: 1 } }),
  credential_rotated: (w) => ({ subject: `inst:${w.a.installationId}`, payload: { installationId: w.a.installationId, generation: 2 } }),
  reset: (w) => ({ subject: `inst:${w.a.installationId}`, payload: { installationId: w.a.installationId, generation: 2, verifier: "v".repeat(64) } }),
  suspended: (w) => ({ subject: `inst:${w.a.installationId}`, payload: { installationId: w.a.installationId, verifier: "v".repeat(64), generation: 1, priorStatus: "active" } }),
  unsuspended: (w) => ({ subject: `inst:${w.s.installationId}`, payload: { installationId: w.s.installationId, priorStatus: "active" } }),
  rotation_required: (w) => ({ subject: `inst:${w.b.installationId}`, payload: { installationId: w.b.installationId } }),
  config_set: () => ({ subject: "config:provisional_enabled", payload: { key: "provisional_enabled", value: "0", previous: "1" } }),
  complimentary_approved: (w) => ({ subject: `claim:${w.claim}`, payload: { claimId: w.claim, appTransactionId: w.atid, claimCode: "CODE-1234", claimedAt: 0 } }),
  complimentary_rejected: (w) => ({ subject: `claim:${w.claim2}`, payload: { claimId: w.claim2 } }),
  complimentary_revoked: (w) => ({ subject: `claim:${w.claim}`, payload: { claimId: w.claim, appTransactionId: w.atid, claimCode: "CODE-1234", claimedAt: 0 } }),
  slot_reassigned: (w) => ({ subject: "ent:subscription:S1", payload: { kind: "subscription", entitlementId: "S1", fromInstallation: w.a.installationId, toInstallation: w.b.installationId } }),
  displacement_reset: () => ({ subject: "ent:subscription:S1", payload: { kind: "subscription", entitlementId: "S1" } }),
  token_disabled: (w) => ({ subject: `inst:${w.b.installationId}`, payload: { installationId: w.b.installationId, tokenVersion: w.tb.version, registrationId: w.tb.registration } }),
  token_removed: (w) => ({ subject: `inst:${w.a.installationId}`, payload: { installationId: w.a.installationId, tokenHash: w.ta.hash, tokenVersion: w.ta.version } }),
  apple_fact: () => ({
    subject: "sub:S1",
    payload: {
      facts: {
        transactions: [{
          transactionId: "S1-1", originalTransactionId: "S1", environment: "Xcode", productId: "com.trialbyfyre.nextseason.plus.monthly",
          purchaseDate: 1, expiresDate: Date.now() + 1e9, revocationDate: Date.now() - 1000, isUpgraded: false, signedDate: Date.now(),
        }],
        renewals: [],
        statuses: [{ originalTransactionId: "S1", status: 5, lastTransactionId: "S1-1", orderKey: Date.now(), source: "notification", affirmative: false }],
      },
    },
  }),
  quota_corrected: () => ({ subject: "provider:motn", payload: { periodKey: "p", used: 0, epoch: 1 } }),
  motn_activated: () => ({ subject: "provider:motn", payload: { periodKey: "p", used: 5, provisional: 1, seen: 5, epoch: 1, hard: 1000, planning: 800, provisionalLimit: 80 } }),
  motn_deactivated: () => ({ subject: "provider:motn", payload: {} }),
  motn_limits: () => ({ subject: "provider:motn", payload: { hard: 900, planning: 700, provisional: 70, periodKey: "p", previous: { hard: 1000, planning: 800, provisional: 80 } } }),
  motn_show_matched: () => ({ subject: "show:1", payload: { showId: 1, lookupId: "6" } }),
  motn_season_matched: () => ({ subject: "show:1", payload: { showId: 1, title: "Season 1", season: 2 } }),
  motn_alias_decided: () => ({ subject: "motn-alias:US:hbo", payload: { country: "US", oldService: "hbo", newService: "max", approved: 1 } }),
  motn_freeze_confirmed: () => ({ subject: "motn-freeze:US:netflix", payload: { country: "US", service: "netflix" } }),
};

// Fields that change on every application by design: the self-record (§4.1)
// and the projection token / due times (§6.6).
const VOLATILE = ["security_changed_at", "security_effects.at", "config_ops.at", "decided_at", "projection_token", "projection_due_at", "readiness_push_due_at", "status_signed_at"];

async function apply(action: string, subject: string, payload: Payload, opId: string, mode: "live" | "replay" = "live") {
  await db().batch(effectStatements({ db: db(), where: "1 = 1", opId, subject, backend: "dev", mode }, action, payload));
}

describe("catalog (P2-31)", () => {
  it("covers every action", () => {
    expect(Object.keys(PAYLOADS).sort()).toEqual(Object.keys(CATALOG).sort());
  });

  for (const action of Object.keys(PAYLOADS)) {
    it(`${action}: applying twice equals applying once, except the self-record`, async () => {
      const w = await world();
      const { subject, payload } = PAYLOADS[action]!(w);
      const before = await dumpTables(db(), VOLATILE);
      const opId = uuid();
      await apply(action, subject, payload, opId);
      const once = await dumpTables(db(), VOLATILE);
      expect(once, "the effect changed something").not.toEqual(before);
      expect(await count(`SELECT COUNT(*) FROM security_effects WHERE subject = ? AND op_id = ?`, subject, opId)).toBe(1);
      await apply(action, subject, payload, opId);
      expect(await dumpTables(db(), VOLATILE)).toEqual(once);
      // Replay mode (with the missing-row effect first) on the present row: same.
      await apply(action, subject, payload, opId, "replay");
      expect(await dumpTables(db(), VOLATILE)).toEqual(once);
    });
  }
});

describe("access removal turns monitoring off in the same batch (P2-33)", () => {
  for (const action of ["suspended", "reset", "credential_rotated"]) {
    it(action, async () => {
      const w = await world();
      const { subject, payload } = PAYLOADS[action]!(w);
      await apply(action, subject, payload, uuid());
      const id = w.a.installationId;
      expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE installation_id = ? AND effective_monitoring = 1`, id)).toBe(0);
      expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE installation_id = ? AND needs_fresh_state = 1`, id)).toBe(2);
      expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ? AND state = 'effective'`, id)).toBe(0);
      const row = await db().prepare(`SELECT projection_token FROM installations WHERE id = ?`).bind(id).first<{ projection_token: string }>();
      expect(row?.projection_token).not.toBe("seed");
      // D's sharer projection is bumped too (P2-34).
      const sharer = await db().prepare(`SELECT projection_token FROM installations WHERE id = ?`).bind(w.d.installationId).first<{ projection_token: string }>();
      expect(sharer?.projection_token).not.toBe("seed");
    });
  }
});

describe("config_set tightening", () => {
  it("classifies switches, versions and caps", () => {
    expect(configTightens("registration_enabled", "1", "0")).toBe(true);
    expect(configTightens("registration_enabled", "0", "1")).toBe(false);
    expect(configTightens("min_bundle_version", "1.2", "1.10")).toBe(true);
    expect(configTightens("min_bundle_version", "1.10", "1.2")).toBe(false);
    expect(configTightens("provisional_cap", "100", "50")).toBe(true);
    expect(configTightens("provisional_cap", "50", "100")).toBe(false);
  });
});

// ------------------------------------------------------------ replay
/** Journal a catalog op the way the live path does. */
async function journaled(action: string, subject: string, payload: Payload) {
  const ctx = await openContext(db());
  const out = await runJournaled({ db: db(), journal: journal() }, ctx, { subject, action, payload }, (g, [opId]) =>
    effectStatements({ db: db(), where: g.where, opId: opId!, subject, backend: "dev", mode: "live" }, action, payload));
  if (!out.ok) throw new Error(out.reason);
  return out.opId;
}

async function openReplay(restoreId = uuid()) {
  await runSqlFile(journal(), "step1-journal.sql", { journal_fence: uuid().replaceAll("-", ""), restore_id: restoreId });
  await runSqlFile(db(), "step1-main.sql", { fence: uuid().replaceAll("-", "") });
  await runSqlFile(journal(), "step1b-journal.sql", { restore_id: restoreId });
  await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000 WHERE id = 1`).run();
  await runSqlFile(journal(), "step2-journal.sql", { bookmark: "bm", restore_id: restoreId });
  await runSqlFile(journal(), "step3-journal.sql", { restore_id: restoreId });
  await runSqlFile(journal(), "step4-request-replay.sql", { restore_id: restoreId });
  return restoreId;
}

const report = async (restoreId: string) =>
  (await journal().prepare(`SELECT action, result FROM replay_report WHERE restore_id = ? ORDER BY seq`).bind(restoreId).all()).results;

describe("replay job", () => {
  it("does nothing outside the runbook window", async () => {
    expect(await runReplayJob(apiEnv())).toBe("idle");
  });

  it("P2-6, P2-7: applies uncertain tightening rows and skips loosening ones", async () => {
    const i = await seedInstallation({ status: "suspended" });
    const j = await seedInstallation();
    const unsuspend = await journaled("unsuspended", `inst:${i.installationId}`, { installationId: i.installationId, priorStatus: "active" });
    const suspend = await journaled("suspended", `inst:${j.installationId}`, { installationId: j.installationId, verifier: "v".repeat(64) });
    // Both rows' outcomes became unknown (e.g. --already-restored) and the
    // restore lost both effects.
    await journal().prepare(`UPDATE journal SET outcome = 'uncertain'`).run();
    await db().prepare(`DELETE FROM security_ops`).run();
    await db().prepare(`UPDATE installations SET status = CASE id WHEN ? THEN 'suspended' ELSE 'active' END`).bind(i.installationId).run();
    const restoreId = await openReplay();
    expect(await runReplayJob(apiEnv())).toBe("done");
    expect(await statusOf(i.installationId)).toBe("suspended"); // loosening: not applied
    expect(await statusOf(j.installationId)).toBe("suspended"); // tightening: applied
    expect(await report(restoreId)).toEqual([
      { action: "unsuspended", result: "not_applied_uncertain" },
      { action: "suspended", result: "applied" },
    ]);
    expect([unsuspend, suspend].length).toBe(2);
  });

  it("P2-9: recreates a deleted, suspended or reset installation the restore removed", async () => {
    const ids = { deleted: uuid(), suspended: uuid(), reset: uuid() };
    for (const [action, id] of Object.entries(ids)) {
      await seedInstallation({ id });
      const verifier = (await db().prepare(`SELECT credential_verifier AS v FROM installations WHERE id = ?`).bind(id).first<{ v: string }>())!.v;
      await journaled(action, `inst:${id}`, { installationId: id, verifier, generation: 1 });
    }
    const devices = await Promise.all(Object.values(ids).map(async (id) => id));
    await db().prepare(`DELETE FROM installations`).run();
    await db().prepare(`DELETE FROM security_ops`).run();
    await openReplay();
    expect(await runReplayJob(apiEnv())).toBe("done");
    expect(await statusOf(ids.deleted)).toBe("deleted");
    expect(await statusOf(ids.suspended)).toBe("suspended");
    expect(await statusOf(ids.reset)).toBe("reset");
    expect(devices).toHaveLength(3);
  });

  it("P2-8, P2-67: a crash after a main batch resumes without reapplying, and bookkeeping comes from the receipt", async () => {
    const rows: string[] = [];
    for (let k = 0; k < 3; k++) {
      const i = await seedInstallation();
      rows.push(i.installationId);
      await journaled("suspended", `inst:${i.installationId}`, { installationId: i.installationId, verifier: "v".repeat(64) });
    }
    await db().prepare(`DELETE FROM security_ops`).run();
    await db().prepare(`UPDATE installations SET status = 'active', last_security_op = NULL`).run();
    await journal().prepare(`UPDATE journal SET last_applied_at = last_applied_at - 86400000`).run();
    const restoreId = await openReplay();
    let calls = 0;
    await expect(runReplayJob(apiEnv(), {
      afterMainBatch: async () => { if (++calls === 2) throw new Error("crash"); },
    })).rejects.toThrow("crash");
    // The second op committed but its bookkeeping didn't; the lease is still held.
    await journal().prepare(`UPDATE flags SET replay_lease_until = 0`).run();
    expect(await runReplayJob(apiEnv())).toBe("done");
    expect(await report(restoreId)).toEqual([
      { action: "suspended", result: "applied" },
      // Its effect committed in the crashed run before any report row, so the
      // rerun finds the receipt and honestly reports it as already present.
      { action: "suspended", result: "skipped" },
      { action: "suspended", result: "applied" },
    ]);
    for (const id of rows) expect(await statusOf(id)).toBe("suspended");
    expect(await count(`SELECT COUNT(*) FROM security_ops`)).toBe(3);
    // last_applied_at reconciled from the receipts (R2): all within the last minute.
    const stale = await journal().prepare(
      `SELECT COUNT(*) AS n FROM journal WHERE last_applied_at < CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) - 60000`,
    ).first<{ n: number }>();
    expect(stale?.n).toBe(0);
  });

  it("selects by last application, so an old operation replayed recently stays a candidate", async () => {
    const i = await seedInstallation();
    await journaled("suspended", `inst:${i.installationId}`, { installationId: i.installationId, verifier: "v".repeat(64) });
    await journal().prepare(`UPDATE journal SET at = at - 44 * 86400000`).run(); // first applied 44 days ago
    const rows = await runSqlFile(journal(), "step4-list-replay.sql");
    expect(rows).toHaveLength(1);
    await journal().prepare(`UPDATE journal SET last_applied_at = last_applied_at - 32 * 86400000`).run();
    expect(await runSqlFile(journal(), "step4-list-replay.sql")).toHaveLength(0);
  });

  it("refuses step 4 until the job is done, and a second job can't run while one holds the lease", async () => {
    const i = await seedInstallation();
    await journaled("suspended", `inst:${i.installationId}`, { installationId: i.installationId, verifier: "v".repeat(64) });
    const restoreId = await openReplay();
    expect((await runSqlFile(journal(), "step4-journal.sql", { restore_id: restoreId }))[0]).toMatchObject({ runbook_step: 3 });
    await journal().prepare(`UPDATE flags SET replay_lease_owner = 'other', replay_lease_until = 9e15`).run();
    expect(await runReplayJob(apiEnv())).toBe("idle");
    await journal().prepare(`UPDATE flags SET replay_lease_until = 0`).run();
    expect(await runReplayJob(apiEnv())).toBe("done");
    expect((await runSqlFile(journal(), "step4-journal.sql", { restore_id: restoreId }))[0]).toMatchObject({ runbook_step: 4 });
  });
});

// ------------------------------------------------------- owner requests
async function ownerRequest(action: string, subject: string, args: Payload = {}, requestId = uuid()) {
  const [row] = await runSqlFile(journal(), "owner-request.sql", {
    request_id: requestId, op_id: uuid(), action, subject, args_json: JSON.stringify(args),
  });
  return { requestId, row };
}
const requestRow = (id: string) =>
  journal().prepare(`SELECT * FROM owner_requests WHERE request_id = ?`).bind(id).first<Record<string, any>>();

describe("owner requests", () => {
  it("P2-30: the script's insert is refused during maintenance and the job doesn't run", async () => {
    const i = await seedInstallation();
    await setMaintenance(true);
    const { row } = await ownerRequest("suspended", `inst:${i.installationId}`);
    expect(row).toBeUndefined();
    await setMaintenance(false);
    await ownerRequest("suspended", `inst:${i.installationId}`);
    await setMaintenance(true);
    expect(await runOwnerRequests(apiEnv())).toEqual({});
    expect(await statusOf(i.installationId)).toBe("active");
  });

  it("P2-48: a re-run with the same request ID applies once with one op_id", async () => {
    const i = await seedInstallation();
    const first = await ownerRequest("suspended", `inst:${i.installationId}`);
    const again = await ownerRequest("suspended", `inst:${i.installationId}`, {}, first.requestId);
    expect(again.row!.op_id).toBe(first.row!.op_id);
    expect(await runOwnerRequests(apiEnv())).toEqual({ done: 1 });
    expect(await statusOf(i.installationId)).toBe("suspended");
    const r = await requestRow(first.requestId);
    expect(r).toMatchObject({ state: "done", op_id: first.row!.op_id });
    expect(await count(`SELECT COUNT(*) FROM security_ops WHERE op_id = ?`, first.row!.op_id)).toBe(1);
  });

  it("P2-48: a job that crashed after the commit is resumed by op_id, not re-run", async () => {
    const i = await seedInstallation();
    const { requestId, row } = await ownerRequest("suspended", `inst:${i.installationId}`);
    // First job claims and commits, then "crashes" before finishing the row.
    await runOwnerRequests(apiEnv());
    await journal().prepare(`UPDATE owner_requests SET state = 'claimed', claim_until = 0, result_json = NULL WHERE request_id = ?`).bind(requestId).run();
    expect(await runOwnerRequests(apiEnv())).toEqual({ done: 1 });
    expect(await count(`SELECT COUNT(*) FROM security_ops WHERE op_id = ?`, row!.op_id)).toBe(1);
    const j = await journal().prepare(`SELECT COUNT(*) AS n FROM journal WHERE op_id = ?`).bind(row!.op_id).first<{ n: number }>();
    expect(j?.n).toBe(1);
  });

  it("P2-48: two jobs claiming at once execute a request once", async () => {
    const i = await seedInstallation();
    await ownerRequest("suspended", `inst:${i.installationId}`);
    const [x, y] = await Promise.all([runOwnerRequests(apiEnv()), runOwnerRequests(apiEnv())]);
    expect((x.done ?? 0) + (y.done ?? 0)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM security_ops`)).toBe(1);
  });

  it("P2-48: a live claim isn't taken over; an abandoned one is", async () => {
    const i = await seedInstallation();
    const { requestId } = await ownerRequest("suspended", `inst:${i.installationId}`);
    await journal().prepare(`UPDATE owner_requests SET state = 'claimed', claimed_by = 'x', claim_until = 9e15 WHERE request_id = ?`).bind(requestId).run();
    expect(await runOwnerRequests(apiEnv())).toEqual({});
    await journal().prepare(`UPDATE owner_requests SET claim_until = 0 WHERE request_id = ?`).bind(requestId).run();
    expect(await runOwnerRequests(apiEnv())).toEqual({ done: 1 });
  });

  it("refuses actions outside the catalog and runbook-managed config keys", async () => {
    const a = await ownerRequest("set_fence", "config:fence", { value: "x" });
    const b = await ownerRequest("config_set", "config:fence", { value: "x" });
    expect(await runOwnerRequests(apiEnv())).toEqual({ refused: 2 });
    expect((await requestRow(a.requestId))!.state).toBe("refused");
    expect((await requestRow(b.requestId))!.state).toBe("refused");
  });

  it("P2-57: an 'applied' review is refused when a later operation on the subject exists", async () => {
    const i = await seedInstallation({ status: "suspended" });
    const subject = `inst:${i.installationId}`;
    // An uncertain unsuspend, later a committed suspension (newer).
    const old = await journaled("unsuspended", subject, { installationId: i.installationId, priorStatus: "active" });
    await journal().prepare(`UPDATE journal SET outcome = 'uncertain' WHERE op_id = ?`).bind(old).run();
    await db().prepare(`UPDATE installations SET status = 'suspended'`).run();
    await journaled("suspended", subject, { installationId: i.installationId, verifier: "v".repeat(64) });
    await runSqlFile(journal(), "review-uncertain.sql", { op_id: old, resolution: "applied" });
    const requestId = uuid();
    const [row] = await runSqlFile(journal(), "review-applied-request.sql", { op_id: old, request_id: requestId, new_op_id: uuid() });
    expect(row).toMatchObject({ state: "requested" });
    expect(await runOwnerRequests(apiEnv())).toEqual({ refused: 1 });
    const r = await requestRow(requestId);
    expect(JSON.parse(r!.result_json)).toMatchObject({ reason: "superseded" });
    expect(await statusOf(i.installationId)).toBe("suspended");
  });

  it("an 'applied' review with no later operation applies the original action", async () => {
    const i = await seedInstallation({ status: "suspended" });
    const old = await journaled("unsuspended", `inst:${i.installationId}`, { installationId: i.installationId, priorStatus: "active" });
    await journal().prepare(`UPDATE journal SET outcome = 'uncertain' WHERE op_id = ?`).bind(old).run();
    await db().prepare(`UPDATE installations SET status = 'suspended'`).run();
    await runSqlFile(journal(), "review-uncertain.sql", { op_id: old, resolution: "applied" });
    await runSqlFile(journal(), "review-applied-request.sql", { op_id: old, request_id: uuid(), new_op_id: uuid() });
    expect(await runOwnerRequests(apiEnv())).toEqual({ done: 1 });
    expect(await statusOf(i.installationId)).toBe("active");
  });

  it("serializes two requests on one subject (subject_busy waits)", async () => {
    const i = await seedInstallation();
    const subject = `inst:${i.installationId}`;
    // A pending journal row on the subject from another writer.
    await journal().prepare(
      `INSERT INTO journal (op_id, at, subject, action, payload_json, deadline, outcome) VALUES (?, 0, ?, 'suspended', '{}', 9e15, 'pending')`,
    ).bind(uuid(), subject).run();
    const { requestId } = await ownerRequest("rotation_required", subject);
    expect(await runOwnerRequests(apiEnv())).toEqual({ waiting: 1 });
    expect((await requestRow(requestId))!.state).toBe("requested");
  });
});

describe("HTTP deletion is journaled before 204", () => {
  it("writes a committed 'deleted' journal row", async () => {
    const c = new Client();
    const d = await c.register();
    expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(204);
    const j = await env.JOURNAL.prepare(`SELECT outcome FROM journal WHERE action = 'deleted'`).first<{ outcome: string }>();
    expect(j?.outcome).toBe("committed");
  });
});
