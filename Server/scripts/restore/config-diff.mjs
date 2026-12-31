// Runbook step 5 check (Phase 2 §4.4): prints every config key whose value
// differs from its latest committed config-set journal row. Arguments are
// wrangler --json outputs: the journal query, then the main config query.
const [expectedJson, actualJson] = process.argv.slice(2);
const rows = (json) => JSON.parse(json).at(-1)?.results ?? [];
export function configDiff(expected, actual) {
  const current = new Map(actual.map((r) => [r.key, r.value]));
  const diffs = [];
  for (const row of expected) {
    const key = String(row.subject).replace(/^config:/, "");
    const { value } = JSON.parse(row.payload_json);
    if (current.get(key) !== value) diffs.push({ key, journal: value, config: current.get(key) ?? null });
  }
  return diffs;
}
if (expectedJson !== undefined) {
  const diffs = configDiff(rows(expectedJson), rows(actualJson));
  if (diffs.length === 0) console.log("Config matches the journal.");
  for (const d of diffs) console.log(`Config differs: ${d.key} is ${d.config} but the latest config-set was ${d.journal}`);
  if (diffs.length > 0) process.exitCode = 1;
}
