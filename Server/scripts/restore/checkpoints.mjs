// @ts-check
// Runbook step 6 helper: turns the journal's quota_checkpoints rows (wrangler
// --json output) into the SELECT that step6-main.sql reads. Shared with the
// tests so the script and the drill can't drift apart. The rows travel as one JSON
// value: D1 allows only a few terms in a compound SELECT.

/** @param {Array<Record<string, unknown>>} rows */
export function checkpointSelect(rows) {
  const text = (/** @type {unknown} */ s) => {
    const v = String(s);
    if (!/^[A-Za-z0-9@_.:-]{1,64}$/.test(v)) throw new Error(`unexpected checkpoint key: ${v}`);
    return v;
  };
  const num = (/** @type {unknown} */ v) => {
    const x = Number(v);
    if (!Number.isInteger(x) || x < 0) throw new Error(`unexpected checkpoint number: ${v}`);
    return x;
  };
  const keys = ["provider", "period_key", "used_high_water", "provisional_high_water", "hard_limit", "planning_limit",
    "provisional_limit", "correction_epoch", "provider_used_seen"];
  const values = rows.map((r) => keys.map((k, i) =>
    i < 2 ? text(r[k]) : num(k === "correction_epoch" || k === "provider_used_seen" ? r[k] ?? 0 : r[k])));
  return `SELECT ${keys.map((k, i) => `json_extract(value, '$[${i}]') AS ${k}`).join(", ")} FROM json_each('${JSON.stringify(values)}')`;
}

// CLI: node checkpoints.mjs '<wrangler --json output>'
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const out = JSON.parse(process.argv[2] ?? "[]");
  process.stdout.write(checkpointSelect(out.flatMap((/** @type {any} */ r) => r.results ?? [])));
}
