import { describe, expect, it } from "vitest";
import { guardedBatch, openContext } from "../src/db/guarded";
import { NOW_MS } from "../src/db/sql";
import { count, db, useFreshDatabases } from "./helpers";

useFreshDatabases();

const insertCheckpoint = (name: string) => (g: { where: string }) => [
  db().prepare(`INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '{}', 0 WHERE ${g.where}`).bind(name),
];

describe("guardedBatch (design §3)", () => {
  it("commits dependent statements and leaves write_guards empty", async () => {
    const ctx = await openContext(db());
    const outcome = await guardedBatch(db(), ctx, insertCheckpoint("a"));
    expect(outcome.ok).toBe(true);
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM write_guards`)).toBe(0);
  });

  it("commits nothing after the fence changes (fenced)", async () => {
    const ctx = await openContext(db());
    await db().prepare(`UPDATE config SET value = 'new-fence' WHERE key = 'fence'`).run();
    const outcome = await guardedBatch(db(), ctx, insertCheckpoint("a"));
    expect(outcome).toEqual({ ok: false, reason: "fenced" });
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(0);
  });

  it("commits nothing past the writer deadline on the database clock (expired)", async () => {
    const ctx = { ...(await openContext(db())) };
    const past = { ...ctx, deadline: ctx.start - 1 };
    const outcome = await guardedBatch(db(), past, insertCheckpoint("a"));
    expect(outcome).toEqual({ ok: false, reason: "expired" });
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(0);
  });

  it("uses a fresh guard per batch, so several batches in one context commit (P1-3b)", async () => {
    const ctx = await openContext(db());
    expect((await guardedBatch(db(), ctx, insertCheckpoint("a"))).ok).toBe(true);
    expect((await guardedBatch(db(), ctx, insertCheckpoint("b"))).ok).toBe(true);
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(2);
  });

  it("guards on installation generation and status", async () => {
    const id = crypto.randomUUID();
    await db().prepare(
      `INSERT INTO installations (id, status, environment, created_at, last_contact_at, credential_generation)
       VALUES (?, 'active', 'dev', 0, 0, 3)`,
    ).bind(id).run();
    const ctx = await openContext(db());
    const ok = await guardedBatch(db(), ctx, insertCheckpoint("a"), {
      installation: { id, generation: 3, allowedStatuses: ["active", "provisional"] },
    });
    expect(ok.ok).toBe(true);
    const stale = await guardedBatch(db(), ctx, insertCheckpoint("b"), {
      installation: { id, generation: 2, allowedStatuses: ["active"] },
    });
    expect(stale).toEqual({ ok: false, reason: "installation_changed" });
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(1);
  });

  it("reads the database clock with julianday (no subsec dependency, P1-R8)", async () => {
    const row = await db().prepare(`SELECT ${NOW_MS} AS now`).first<{ now: number }>();
    expect(Math.abs(row!.now - Date.now())).toBeLessThan(60_000);
  });
});
