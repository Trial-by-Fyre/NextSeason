// Detecting a main-database restore done outside the runbook (design §2.4).
// Detection only (F1): such a restore is unsupported; on detection the system
// is suspended until the owner reconciles through the runbook.
// The journal keeps high-water marks of a canary counter that every 5-minute
// cron run increments, and of events.seq. A main value below its high-water
// mark means the main database went back in time.

import { guardedBatch, type WriteContext } from "./db/guarded";
import { NOW_MS } from "./db/sql";
import { readJournalFlagsUncached } from "./journal";
import { raiseAlert } from "./ops";

export type CanaryResult = "ok" | "restore_detected" | "skipped";

export async function checkRestoreCanary(
  deps: { db: D1Database; journal: D1Database },
  ctx: WriteContext,
  hooks: { afterMarksRead?: () => Promise<void> } = {},
): Promise<CanaryResult> {
  const { db, journal } = deps;
  const flags = await readJournalFlagsUncached(journal);
  if (flags.maintenanceMode) return "skipped";
  // Read the marks *before* incrementing, so an overlapping run that raises
  // them in between can't make this run look rewound (acceptance M2).
  const { results } = await journal
    .prepare(`SELECT name, high_water FROM canary`)
    .all<{ name: string; high_water: number }>();
  const high = new Map(results.map((r) => [r.name, r.high_water]));
  await hooks.afterMarksRead?.();

  const bumped = await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `UPDATE config SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
        WHERE key = 'restore_canary' AND ${g.where} RETURNING value`,
    ),
  ]);
  if (!bumped.ok) return "skipped";
  const canary = Number((bumped.results[0]!.results[0] as { value: string } | undefined)?.value ?? 0);
  const seqRow = await db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM events`).first<{ seq: number }>();
  const seq = seqRow?.seq ?? 0;

  // The canary was just incremented, so it must exceed its previous mark.
  const rewound = (high.has("canary") && canary <= high.get("canary")!) ||
    (high.has("events_seq") && seq < high.get("events_seq")!);

  if (rewound) {
    // Escalate: maintenance on (unless an owner-run runbook is in progress).
    await journal
      .prepare(
        `UPDATE flags SET maintenance_mode = 1, restore_detected_at = ${NOW_MS} WHERE id = 1 AND runbook_step = 0`,
      )
      .run();
    await raiseAlert(db, ctx, "restore_detected_outside_runbook", "critical");
    return "restore_detected";
  }

  await journal.batch([
    journal.prepare(
      `INSERT INTO canary (name, high_water, at)
       SELECT 'canary', ?1, ${NOW_MS} WHERE (SELECT maintenance_mode FROM flags WHERE id = 1) = 0
         AND (SELECT journal_fence FROM flags WHERE id = 1) = ?3
       ON CONFLICT (name) DO UPDATE SET high_water = MAX(high_water, excluded.high_water), at = excluded.at`,
    ).bind(canary, seq, flags.journalFence),
    journal.prepare(
      `INSERT INTO canary (name, high_water, at)
       SELECT 'events_seq', ?2, ${NOW_MS} WHERE (SELECT maintenance_mode FROM flags WHERE id = 1) = 0
         AND (SELECT journal_fence FROM flags WHERE id = 1) = ?3
       ON CONFLICT (name) DO UPDATE SET high_water = MAX(high_water, excluded.high_water), at = excluded.at`,
    ).bind(canary, seq, flags.journalFence),
  ]);
  return "ok";
}
