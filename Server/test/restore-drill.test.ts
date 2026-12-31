// Local timestamp-restore drill (Phase 2 §13, P2-47): the hosted drill's
// timeline against the restore simulation, for every landing position (before
// group 1, between the groups, after group 2), plus a second restore that
// lands between the first restore and its replay. Runbook SQL files are the
// scripts' own; replay is the Worker's runbook-window job.

import { describe, expect, it } from "vitest";
import { credentialVerifier } from "../src/http/auth";
import { runOwnerRequests } from "../src/security/owner-requests";
import { runReplayJob } from "../src/security/replay";
import { runProjectionCron } from "../src/projection";
import { bearerFor, Client, fakeJws, NOTIFICATION_PATH, PLUS_MONTHLY, watchlist, type Device } from "./api";
import { count, db, journal, restoreSnapshot, setFlag, takeSnapshot, useFreshDatabases, type Snapshot } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { seedClaim, seedInstallation, seedLink } from "./world";

useFreshDatabases();

const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll("-", "");
const NAMES = ["I1", "I2", "I3", "I4", "I5", "I6", "I7", "I8", "I10", "I11", "I12", "I13"] as const;
type Name = (typeof NAMES)[number] | "I9";
type Landing = "before" | "between" | "after";

class Drill {
  c = new Client();
  dev = {} as Record<Name, Device>;
  rotated = {} as Record<"I4" | "I11", Device>;
  claims = {} as Record<"C1" | "C2" | "C3", string>;
  snaps = {} as Record<Landing, Snapshot>;

  async owner(action: string, subject: string, args: Record<string, unknown> = {}) {
    const [row] = await runSqlFile(journal(), "owner-request.sql", {
      request_id: uuid(), op_id: uuid(), action, subject, args_json: JSON.stringify(args),
    });
    expect(row, `${action} ${subject} request`).toBeDefined();
    const tally = await runOwnerRequests(this.c.env);
    expect(tally, `${action} ${subject}`).toEqual({ done: 1 });
  }
  inst = (n: Name) => `inst:${this.dev[n].installationId}`;

  async ok(status: number, what: string, call: Promise<{ status: number; body: unknown }>) {
    const r = await call;
    expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBe(status);
    await this.c.settle();
  }

  async rotate(n: "I4" | "I11") {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    await this.ok(202, `rotate ${n}`, this.c.call("POST", "/v1/credentials/rotate", { device: this.dev[n], body: { newVerifier: await credentialVerifier(secret) } }));
    const next = { ...this.dev[n], secret, bearer: bearerFor(this.dev[n].installationId, secret) };
    await this.ok(200, `promote ${n}`, this.c.call("GET", "/v1/installations/current", { device: next }));
    this.rotated[n] = next;
  }

  async setup() {
    await setFlag("provisional_enabled", "1");
    await setFlag("min_bundle_version", "1");
    for (const n of NAMES) this.dev[n] = await seedInstallation({ atid: n === "I13" ? "atid-c2" : `atid-${n}` });
    this.claims.C1 = await seedClaim({ atid: "atid-c1" });
    this.claims.C2 = await seedClaim({ atid: "atid-c2" });
    this.claims.C3 = await seedClaim({ atid: "atid-c3" });
    await seedLink("subscription", "S1", this.dev.I3.installationId, "effective", "atid-I3");
    await db().prepare(
      `INSERT INTO sub_transactions (transaction_id, original_transaction_id, environment, product_id, purchase_date,
         expires_date, expires_signed_at, first_seen_signed_at)
       VALUES ('S1-1', 'S1', 'Xcode', ?1, ?2, ?3, ?4, ?4)`,
    ).bind(PLUS_MONTHLY, Date.now() - 86_400_000, Date.now() + 30 * 86_400_000, Date.now() - 1000).run();
    await db().prepare(
      `INSERT INTO sub_status (original_transaction_id, status, status_signed_at, last_transaction_id) VALUES ('S1', 1, ?, 'S1-1')`,
    ).bind(Date.now() - 1000).run();
    for (const [k, n] of NAMES.entries()) {
      await this.ok(200, `watchlist ${n}`, this.c.call("PUT", "/v1/watchlist", { device: this.dev[n], body: watchlist(1, [1, 2, 3]) }));
      await this.ok(200, `token ${n}`, this.c.call("PUT", "/v1/apns-token", {
        device: this.dev[n], body: { authorizationStatus: "authorized", token: (k + 10).toString(16).padStart(2, "0").repeat(32) },
      }));
    }
    await db().prepare(`UPDATE shows SET validation = 'valid', admitted_at = 0`).run();
    await db().prepare(`UPDATE installations SET projection_due_at = 0`).run();
    await runProjectionCron(this.c.env);
  }

  async group1() {
    await this.ok(204, "delete I1", this.c.call("DELETE", "/v1/installations/current", { device: this.dev.I1 }));
    await this.ok(200, "withdraw I3", this.c.call("PUT", "/v1/apns-token", { device: this.dev.I3, body: { authorizationStatus: "denied" } }));
    await this.owner("suspended", this.inst("I2"));
    await this.owner("suspended", this.inst("I3"));
    await this.owner("unsuspended", this.inst("I3"));
    await this.rotate("I4");
    await this.owner("complimentary_approved", `claim:${this.claims.C1}`);
    await this.owner("complimentary_revoked", `claim:${this.claims.C1}`);
    await this.owner("complimentary_approved", `claim:${this.claims.C2}`);
    await this.owner("complimentary_approved", `claim:${this.claims.C3}`);
    await this.owner("suspended", this.inst("I10"));
    await this.owner("config_set", "config:provisional_enabled", { value: "0" });
    await this.owner("purged", this.inst("I8"));
  }

  async group2() {
    this.dev.I9 = await seedInstallation();
    await this.ok(204, "delete I9", this.c.call("DELETE", "/v1/installations/current", { device: this.dev.I9 }));
    await this.ok(204, "delete I5", this.c.call("DELETE", "/v1/installations/current", { device: this.dev.I5 }));
    // §13 lists "unsuspend I10" later in group 2; a suspended installation
    // can't call the API, so it moves before I10's own token DELETE.
    await this.owner("unsuspended", this.inst("I10"));
    await this.ok(204, "delete I10 token", this.c.call("DELETE", "/v1/apns-token", { device: this.dev.I10 }));
    const i12Token = (NAMES.indexOf("I12") + 10).toString(16).padStart(2, "0").repeat(32);
    await this.ok(200, "move I12's token to I13", this.c.call("PUT", "/v1/apns-token", { device: this.dev.I13, body: { authorizationStatus: "authorized", token: i12Token } }));
    const refund = fakeJws({
      notificationUUID: uuid(), notificationType: "REFUND", subtype: null, signedDate: Date.now(), environment: "Xcode", status: 5,
      signedTransactionInfo: fakeJws({
        transactionId: "S1-1", originalTransactionId: "S1", productId: PLUS_MONTHLY, purchaseDate: Date.now() - 86_400_000,
        expiresDate: Date.now() + 30 * 86_400_000, revocationDate: Date.now() - 500, isUpgraded: false, signedDate: Date.now(),
        environment: "Xcode", appTransactionId: "atid-I3",
      }),
      signedRenewalInfo: null,
    });
    await this.ok(200, "refund S1", this.c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: refund } }));
    await this.owner("suspended", this.inst("I6"));
    await this.owner("reset", this.inst("I7"));
    await this.owner("complimentary_revoked", `claim:${this.claims.C3}`);
    await this.rotate("I11");
    await this.owner("config_set", "config:min_bundle_version", { value: "2" });
    await this.ok(200, "watchlist I12", this.c.call("PUT", "/v1/watchlist", { device: this.dev.I12, body: watchlist(2, [1, 2]) }));
  }

  async timeline() {
    await this.setup();
    this.snaps.before = await takeSnapshot(db());
    await this.group1();
    this.snaps.between = await takeSnapshot(db());
    await this.group2();
    this.snaps.after = await takeSnapshot(db());
  }

  /** Runbook steps 1–7 around a restore to `snap`, replay by the Worker job. */
  async restore(snap: Snapshot, options: { beforeReplay?: () => Promise<void> } = {}) {
    const restoreId = uuid();
    await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: restoreId });
    await runSqlFile(db(), "step1-main.sql", { fence: hex() });
    await runSqlFile(journal(), "step1b-journal.sql", { restore_id: restoreId });
    await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000 WHERE id = 1`).run();
    expect((await runSqlFile(journal(), "step2-journal.sql", { bookmark: "bm", restore_id: restoreId }))[0]).toMatchObject({ runbook_step: 2 });
    await restoreSnapshot(db(), snap);
    await options.beforeReplay?.();
    const presentOps = new Set((await db().prepare(`SELECT op_id FROM security_ops`).all<{ op_id: string }>()).results.map((r) => r.op_id));
    const rowsBefore = await subjectRows();
    expect((await runSqlFile(journal(), "step3-journal.sql", { restore_id: restoreId }))[0]).toMatchObject({ runbook_step: 3 });
    await runSqlFile(journal(), "step4-request-replay.sql", { restore_id: restoreId });
    let state;
    do state = await runReplayJob(this.c.env, { batch: 5 }); while (state === "progress");
    expect(state).toBe("done");
    expect((await runSqlFile(journal(), "step4-journal.sql", { restore_id: restoreId }))[0]).toMatchObject({ runbook_step: 4 });
    const rowsAfter = await subjectRows();
    const [s5] = await runSqlFile(journal(), "step5-journal.sql", { restore_id: restoreId });
    await runSqlFile(db(), "step5-main.sql", { fence: hex(), epoch: Number(s5!.event_epoch) });
    await runSqlFile(db(), "step5-identity.sql");
    const cps = await journal().prepare(`SELECT * FROM quota_checkpoints`).all<Record<string, unknown>>();
    const { checkpointSelect } = await import("../scripts/restore/checkpoints.mjs");
    const canary = await db().prepare(`SELECT value FROM config WHERE key = 'restore_canary'`).first<{ value: string }>();
    const seq = await db().prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM events`).first<{ s: number }>();
    await runSqlFile(db(), "step6-motn.sql");
    await runSqlFile(db(), "step6-main.sql", { checkpoints: checkpointSelect(cps.results) });
    await runSqlFile(journal(), "step6-journal.sql", { canary: canary!.value, events_seq: seq!.s, restore_id: restoreId });
    await runSqlFile(db(), "step7-main.sql");
    expect((await runSqlFile(journal(), "step7-journal.sql", { restore_id: restoreId }))[0]).toMatchObject({ runbook_step: 0, maintenance_mode: 0 });
    const report = (await journal().prepare(`SELECT op_id, result FROM replay_report WHERE restore_id = ?`).bind(restoreId).all<{ op_id: string; result: string }>()).results;
    return { presentOps, rowsBefore, rowsAfter, report };
  }

  async code(n: Name, device = this.dev[n]) {
    const r = await this.c.call("GET", "/v1/installations/current", { device });
    await this.c.settle();
    return r.status === 200 ? 200 : `${r.status} ${r.body.error}`;
  }

  /** The §13 table, for a landing position. */
  async expectFinalState(landing: Landing) {
    for (const n of ["I1", "I5", "I9"] as const) expect(await this.code(n), n).toBe("410 installation_deleted");
    expect(await this.code("I8"), "I8").toBe("401 unauthenticated");
    for (const n of ["I2", "I6"] as const) expect(await this.code(n), n).toBe("403 installation_suspended");
    for (const n of ["I3", "I10"] as const) expect(await this.code(n), n).toBe(200);
    expect(await this.code("I7"), "I7").toBe("401 credential_reset");
    const present = { I4: landing !== "before", I11: landing === "after" };
    for (const n of ["I4", "I11"] as const) {
      if (present[n]) {
        expect(await this.code(n, this.rotated[n]), `${n} new`).toBe(200);
        expect(await this.code(n), `${n} old`).toBe("401 unauthenticated");
      } else {
        expect(await this.code(n), `${n} old`).toBe("401 credential_reset");
        expect(await this.code(n, this.rotated[n]), `${n} new`).toBe("401 unauthenticated");
      }
    }
    for (const c of ["C1", "C3"] as const) {
      const row = await db().prepare(`SELECT status, revoked_at FROM complimentary_claims WHERE id = ?`).bind(this.claims[c]).first<{ status: string; revoked_at: number | null }>();
      expect(row?.status, c).toBe("rejected");
      expect(row?.revoked_at, c).not.toBeNull();
      expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_kind = 'complimentary' AND entitlement_id = ?`, this.claims[c])).toBe(0);
    }
    expect(await count(`SELECT COUNT(*) FROM complimentary_claims WHERE id = ? AND status = 'approved'`, this.claims.C2)).toBe(1);
    for (const n of ["I3", "I10", "I12"] as const) {
      expect(await count(`SELECT COUNT(*) FROM apns_tokens WHERE installation_id = ?`, this.dev[n].installationId), `${n} token`).toBe(0);
    }
    expect(await count(`SELECT COUNT(*) FROM sub_transactions WHERE original_transaction_id = 'S1' AND revocation_date IS NOT NULL`)).toBe(1);
    const i3 = await this.c.call("GET", "/v1/installations/current", { device: this.dev.I3 });
    expect(i3.body.effectivePlan, "S1 revoked: I3 not Plus even in the no-downgrade window").toBe("free");
    await this.c.settle();
    const cfg = async (k: string) => (await db().prepare(`SELECT value FROM config WHERE key = ?`).bind(k).first<{ value: string }>())?.value;
    expect(await cfg("provisional_enabled")).toBe("0");
    expect(await cfg("min_bundle_version")).toBe("2");
    await this.ok(200, "I12 resend", this.c.call("PUT", "/v1/watchlist", { device: this.dev.I12, body: watchlist(3, [1, 2]) }));
  }

  /** Check (3): nothing grants access or demand to the removed installations. */
  async expectNoResurrection() {
    for (const n of ["I1", "I2", "I5", "I6", "I8", "I9"] as const) {
      const id = this.dev[n].installationId;
      expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE installation_id = ? AND effective_monitoring = 1`, id), `${n} demand`).toBe(0);
      // A usable token is an enabled token on a live installation (#27 sends
      // only to those). Suspended installations keep their row so an
      // unsuspension restores pushes without an app launch.
      expect(await count(
        `SELECT COUNT(*) FROM apns_tokens t JOIN installations i ON i.id = t.installation_id
          WHERE t.installation_id = ? AND (t.disabled_version IS NULL OR t.disabled_version <> t.token_version)
            AND i.status IN ('active', 'provisional')`, id), `${n} token`).toBe(0);
      if (n !== "I2" && n !== "I6") expect(await count(`SELECT COUNT(*) FROM apns_tokens WHERE installation_id = ?`, id), `${n} token row`).toBe(0);
      expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ? AND state = 'effective'`, id), `${n} link`).toBe(0);
    }
  }

  /** Check (1): every committed op is present once; each subject's
   *  self-record names its last operation in seq order. */
  async expectReplayed() {
    const ops = (await journal().prepare(`SELECT op_id, subject FROM journal WHERE outcome = 'committed' ORDER BY seq`).all<{ op_id: string; subject: string }>()).results;
    expect(ops.length).toBeGreaterThan(20);
    for (const op of ops) expect(await count(`SELECT COUNT(*) FROM security_ops WHERE op_id = ?`, op.op_id), op.subject).toBe(1);
    const last = new Map(ops.map((o) => [o.subject, o.op_id]));
    for (const [subject, opId] of last) {
      const row = await db().prepare(`SELECT op_id FROM security_effects WHERE subject = ?`).bind(subject).first<{ op_id: string }>();
      expect(row?.op_id, subject).toBe(opId);
    }
  }
}

/** Per subject: the fields a second application would change (§13). */
async function subjectRows(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const inst = await db().prepare(
    `SELECT id, status, credential_verifier, credential_generation, deleted_at, rotation_required_at, last_security_op, security_changed_at FROM installations`,
  ).all<Record<string, unknown>>();
  for (const r of inst.results) out.set(`inst:${r.id}`, JSON.stringify(r));
  const claims = await db().prepare(`SELECT id, status, revoked_at, decided_at, last_security_op, security_changed_at FROM complimentary_claims`).all<Record<string, unknown>>();
  for (const r of claims.results) out.set(`claim:${r.id}`, JSON.stringify(r));
  const effects = await db().prepare(`SELECT subject, op_id, at FROM security_effects`).all<{ subject: string; op_id: string; at: number }>();
  for (const r of effects.results) out.set(`effect:${r.subject}`, JSON.stringify(r));
  return out;
}

async function journalSubjects(): Promise<Map<string, string[]>> {
  const ops = (await journal().prepare(`SELECT op_id, subject FROM journal WHERE outcome = 'committed'`).all<{ op_id: string; subject: string }>()).results;
  const map = new Map<string, string[]>();
  for (const o of ops) map.set(o.subject, [...(map.get(o.subject) ?? []), o.op_id]);
  return map;
}

describe("local timestamp-restore drill (§13)", () => {
  for (const landing of ["before", "between", "after"] as const) {
    it(`lands ${landing === "before" ? "before group 1" : landing === "after" ? "after group 2" : "between the groups"}`, async () => {
      const d = new Drill();
      await d.timeline();
      const { presentOps, rowsBefore, rowsAfter, report } = await d.restore(d.snaps[landing]);

      // Coverage: which checks this landing exercises.
      const subjects = await journalSubjects();
      const allPresent = [...subjects].filter(([, ops]) => ops.every((o) => presentOps.has(o))).map(([s]) => s);
      const someLost = [...subjects].filter(([, ops]) => ops.some((o) => !presentOps.has(o))).map(([s]) => s);
      if (landing === "between") {
        expect(allPresent.length).toBeGreaterThan(0);
        expect(someLost.length).toBeGreaterThan(0);
      }

      // Check (2): subjects whose operations were all present are untouched by
      // replay; no present op is reported as applied.
      for (const s of allPresent) {
        expect(rowsAfter.get(s), s).toBe(rowsBefore.get(s));
        expect(rowsAfter.get(`effect:${s}`), s).toBe(rowsBefore.get(`effect:${s}`));
      }
      for (const r of report) if (presentOps.has(r.op_id)) expect(r.result).not.toBe("applied");

      await d.expectReplayed();
      await d.expectFinalState(landing);
      await d.expectNoResurrection();
      // Check (3) again after a projection cycle.
      await runProjectionCron(d.c.env);
      await d.expectNoResurrection();
    }, 60_000);
  }

  it("P2-47: a second restore landing between the first restore and its replay replays again", async () => {
    const d = new Drill();
    await d.timeline();
    let afterRestore1: Snapshot | undefined;
    await d.restore(d.snaps.between, { beforeReplay: async () => { afterRestore1 = await takeSnapshot(db()); } });
    // Weeks later: every operation first happened long ago, but was last
    // applied by the first replay, so it is still a candidate (F3).
    await journal().prepare(`UPDATE journal SET at = at - 44 * 86400000`).run();
    await d.restore(afterRestore1!);
    await d.expectReplayed();
    await d.expectFinalState("between");
    await d.expectNoResurrection();
  }, 60_000);
});
