// Facts merge batches (Phase 2 §5.3). Facts that end or restore access go
// through runJournaled as `apple_fact` operations (one per subscription,
// all in one batch, F9); the rest commit in a plain guarded batch.

import { guardedBatch, type Guard, type InstallationGuard, type WriteContext } from "../db/guarded";
import { runJournaled, type JournalEntry, type JournalRefusal } from "../journal";
import type { GuardFailure } from "../db/guarded";
import { effectStatements } from "../security/catalog";
import { endsOrRestoresAccess, factsFor, mergeStatements, subjectsOf, type FactSet } from "./facts";

export type MergeOutcome =
  | { ok: true; results: D1Result[]; journaled: number }
  | { ok: false; reason: GuardFailure | JournalRefusal };

export async function mergeFactsBatch(
  deps: { db: D1Database; journal: D1Database; backend: string },
  ctx: WriteContext,
  journalFence: string | undefined,
  facts: FactSet,
  options: {
    /** Statements that run first (for example the notification UUID). */
    before?: (g: Guard) => D1PreparedStatement[];
    /** Statements that run after the facts. */
    after?: (g: Guard) => D1PreparedStatement[];
    /** Extra condition for every fact statement (notification UUID gate). */
    gate?: (g: Guard) => string;
    installation?: InstallationGuard;
  } = {},
): Promise<MergeOutcome> {
  const { db } = deps;
  const journaled: { otid: string; facts: FactSet }[] = [];
  const plain: FactSet = { transactions: [], renewals: [], statuses: [] };
  for (const otid of subjectsOf(facts)) {
    const part = factsFor(facts, otid);
    if (endsOrRestoresAccess(part)) {
      journaled.push({ otid, facts: part });
    } else {
      plain.transactions.push(...part.transactions);
      plain.renewals.push(...part.renewals);
      plain.statuses.push(...part.statuses);
    }
  }
  const where = (g: Guard) => (options.gate ? `${g.where} AND ${options.gate(g)}` : g.where);
  const buildPlain = (g: Guard) => mergeStatements(db, where(g), plain);
  const installation = options.installation ? { installation: options.installation } : {};

  if (journaled.length === 0) {
    const outcome = await guardedBatch(db, ctx, (g) => [
      ...(options.before?.(g) ?? []), ...buildPlain(g), ...(options.after?.(g) ?? []),
    ], installation);
    return outcome.ok ? { ok: true, results: outcome.results, journaled: 0 } : outcome;
  }
  const entries: JournalEntry[] = journaled.map((j) => ({
    subject: `sub:${j.otid}`, action: "apple_fact", payload: { facts: j.facts },
  }));
  const outcome = await runJournaled({ db, journal: deps.journal }, ctx, entries, (g, opIds) => [
    ...(options.before?.(g) ?? []),
    ...buildPlain(g),
    ...journaled.flatMap((j, i) => effectStatements({
      db, where: where(g), opId: opIds[i]!, subject: `sub:${j.otid}`, backend: deps.backend, mode: "live",
    }, "apple_fact", { facts: j.facts })),
    ...(options.after?.(g) ?? []),
  ], { ...installation, ...(journalFence !== undefined ? { journalFence } : {}) });
  return outcome.ok ? { ok: true, results: outcome.results, journaled: journaled.length } : { ok: false, reason: outcome.reason };
}
