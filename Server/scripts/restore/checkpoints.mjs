// @ts-check
// Runbook step 6 helper: turns the journal's quota_checkpoints rows (wrangler
// --json output) into the SELECT that step6-main.sql reads. Shared with the
// tests so the script and the drill can't drift apart.

/** @param {Array<Record<string, unknown>>} rows */
export function checkpointSelect(rows) {
  const text = (/** @type {unknown} */ s) => {
    const v = String(s);
    if (!/^[A-Za-z0-9@_.:-]{1,64}$/.test(v)) throw new Error(`unexpected checkpoint key: ${v}`);
    return `'${v}'`;
  };
  const num = (/** @type {unknown} */ v) => {
    const x = Number(v);
    if (!Number.isInteger(x) || x < 0) throw new Error(`unexpected checkpoint number: ${v}`);
    return x;
  };
  const selects = rows.map((r) =>
    `SELECT ${text(r.provider)} AS provider, ${text(r.period_key)} AS period_key, ` +
    `${num(r.used_high_water)} AS used_high_water, ${num(r.provisional_high_water)} AS provisional_high_water, ` +
    `${num(r.hard_limit)} AS hard_limit, ${num(r.planning_limit)} AS planning_limit, ` +
    `${num(r.provisional_limit)} AS provisional_limit`);
  return selects.length
    ? selects.join(" UNION ALL ")
    : "SELECT NULL AS provider, NULL AS period_key, NULL AS used_high_water, NULL AS provisional_high_water, " +
      "NULL AS hard_limit, NULL AS planning_limit, NULL AS provisional_limit WHERE 0";
}

// CLI: node checkpoints.mjs '<wrangler --json output>'
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const out = JSON.parse(process.argv[2] ?? "[]");
  process.stdout.write(checkpointSelect(out.flatMap((/** @type {any} */ r) => r.results ?? [])));
}
