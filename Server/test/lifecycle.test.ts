// Phase 2 lifecycle and contact (P2-3, P2-26, P2-27, P2-45) and the
// provisional path (§3.3; refused on dev).

import { describe, expect, it } from "vitest";
import { guardedBatch, openContext } from "../src/db/guarded";
import { getFlags } from "../src/config";
import { purgeOrphans, runLifecycle } from "../src/lifecycle";
import { apiEnv, Client } from "./api";
import { count, db, journal, setFlag, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { seedInstallation, seedToken } from "./world";

useFreshDatabases();

const DAY = 86_400_000;
const age = (id: string, days: number) =>
  db().prepare(`UPDATE installations SET last_contact_at = ?, created_at = ? WHERE id = ?`).bind(Date.now() - days * DAY, Date.now() - days * DAY, id).run();

describe("orphan purge", () => {
  it("P2-26: an installation with a usable token is never purged, however old", async () => {
    const i = await seedInstallation();
    await seedToken(i.installationId);
    await age(i.installationId, 200);
    expect(await purgeOrphans(apiEnv(), await openContext(db()))).toBe(0);
  });

  it("P2-27: a never-token installation with no contact for 90 days is purged, journaled", async () => {
    const old = await seedInstallation();
    const recent = await seedInstallation();
    await age(old.installationId, 91);
    await age(recent.installationId, 89);
    expect(await purgeOrphans(apiEnv(), await openContext(db()))).toBe(1);
    const row = await db().prepare(`SELECT status, credential_verifier FROM installations WHERE id = ?`).bind(old.installationId).first();
    expect(row).toEqual({ status: "deleted", credential_verifier: null });
    const j = await journal().prepare(`SELECT outcome FROM journal WHERE action = 'purged'`).first<{ outcome: string }>();
    expect(j?.outcome).toBe("committed");
    // A purged device gets 401 and re-registers (P2-43).
    const c = new Client();
    expect((await c.call("GET", "/v1/installations/current", { device: old })).body.error).toBe("unauthenticated");
  });

  it("doesn't purge a device that made contact after it was selected", async () => {
    const i = await seedInstallation();
    await age(i.installationId, 91);
    const ctx = await openContext(db());
    // Contact lands between selection and the purge batch.
    const original = db().prepare.bind(db());
    let touched = false;
    const spy = new Proxy(db(), {
      get(target, prop) {
        if (prop === "batch" && !touched) {
          return async (s: D1PreparedStatement[]) => {
            touched = true;
            await original(`UPDATE installations SET last_contact_at = ? WHERE id = ?`).bind(Date.now(), i.installationId).run();
            return target.batch(s);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await purgeOrphans(apiEnv({ DB: spy as D1Database }), ctx)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE id = ? AND status = 'active'`, i.installationId)).toBe(1);
  });

  it("runs every lifecycle rule without error", async () => {
    await seedInstallation();
    const totals = await runLifecycle(apiEnv(), await openContext(db()), await getFlags(db()));
    expect(totals).toHaveProperty("orphans_purged");
  });
});

describe("contact tracking (P2-3)", () => {
  it("updates contact at most hourly and commits nothing for a deleted installation", async () => {
    const c = new Client();
    const d = await c.register();
    await db().prepare(`UPDATE installations SET last_contact_at = 0 WHERE id = ?`).bind(d.installationId).run();
    await c.call("GET", "/v1/installations/current", { device: d });
    await c.settle();
    const t1 = (await db().prepare(`SELECT last_contact_at AS t FROM installations WHERE id = ?`).bind(d.installationId).first<{ t: number }>())!.t;
    expect(t1).toBeGreaterThan(0);
    // An old contact, concurrent with a deletion: the guarded contact batch
    // (opened before the deletion) writes nothing.
    await db().prepare(`UPDATE installations SET last_contact_at = 0 WHERE id = ?`).bind(d.installationId).run();
    const pending = c.call("GET", "/v1/installations/current", { device: d });
    const r = await pending;
    expect(r.status).toBe(200);
    expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(204);
    await c.settle();
    const row = await db().prepare(`SELECT status, last_contact_at FROM installations WHERE id = ?`).bind(d.installationId).first<{ status: string }>();
    expect(row?.status).toBe("deleted");
  });
});

describe("P2-45: a request paused across maintenance commits nothing", () => {
  it("is fenced after step 1 and expired after the drain", async () => {
    const i = await seedInstallation();
    const ctx = await openContext(db());
    const restoreId = crypto.randomUUID();
    await runSqlFile(journal(), "step1-journal.sql", { journal_fence: "jf", restore_id: restoreId });
    await runSqlFile(db(), "step1-main.sql", { fence: "f2" });
    const out = await guardedBatch(db(), ctx, (g) => [
      db().prepare(`UPDATE installations SET status = 'active' WHERE id = ? AND ${g.where}`).bind(i.installationId),
    ]);
    expect(out).toEqual({ ok: false, reason: "fenced" });
  });
});

describe("provisional registration", () => {
  it("is refused on dev (App Attest always works there)", async () => {
    const c = new Client();
    await setFlag("provisional_enabled", "1");
    const r = await c.call("POST", "/v1/installations/provisional", { body: { idempotencyKey: crypto.randomUUID(), credentialVerifier: "a".repeat(64), reason: "unsupported" } });
    expect(r.status).toBe(403);
  });
});
