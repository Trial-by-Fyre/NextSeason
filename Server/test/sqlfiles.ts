// Runs the scripts' own SQL files in tests, so scripts and tests can't drift.

import { clearJournalCache } from "../src/journal";

const files = {
  ...import.meta.glob("../scripts/restore/sql/*.sql", { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob("../scripts/ops/sql/*.sql", { query: "?raw", import: "default", eager: true }),
} as Record<string, string>;

export async function runSqlFile(database: D1Database, file: string, values: Record<string, string | number> = {}) {
  const path = Object.keys(files).find((p) => p.endsWith(`/${file}`));
  if (!path) throw new Error(`missing ${file}`);
  let text = files[path]!;
  for (const [k, v] of Object.entries(values)) text = text.replaceAll(`{{${k}}}`, String(v));
  const statements = text
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    .split(";").map((s) => s.trim()).filter(Boolean);
  let last: Record<string, unknown>[] = [];
  for (const s of statements) last = (await database.prepare(s).all<Record<string, unknown>>()).results;
  clearJournalCache();
  return last;
}
