#!/usr/bin/env node
// Hosted validation for Phase 3 (#26, P3-49, P3-80, P3-152, P3-153). Owner-run,
// with the owner's approval. It CREATES throwaway Cloudflare resources
// (nextseason-dev-main/-journal D1, nextseason-dev-dispatch/-dlq queues, the
// Workers nextseason-dev and nextseason-dev-provider), checks:
//   1. real MotN replies, up to 136 MB, within the Worker's CPU and memory;
//   2. a restore: MotN stays off until its usage is confirmed, then goes on;
//   3. how much room is left above the largest reply seen;
// then DELETES everything. Takes about an hour. No request reaches MotN or
// TVMaze: the replies saved by the earlier probe are uploaded with the Worker
// (validation/provider-drill.ts), and the MotN key is a made-up word.
//
// Usage (from Server/, wrangler logged in, Node 20+):
//   node validation/drill-p3.mjs <motn-probe folder>   run it
//   node validation/drill-p3.mjs --cleanup-only        delete leftovers
// Results: validation/drill-p3-results.json (not committed). It refuses to start
// if any resource with these names exists, and deletes only what it recorded as
// its own in validation/drill-p3-created.json.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const PROBE = process.argv[2] && !process.argv[2].startsWith("--") ? resolve(process.argv[2]) : null;
const SERVER = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const RESULTS = join(SERVER, "validation/drill-p3-results.json"), RUNS = join(SERVER, "validation/drill-p3-runs.json");
const CREATED = join(SERVER, "validation/drill-p3-created.json");
const MAIN = "nextseason-dev-main", JOURNAL = "nextseason-dev-journal";
const Q = "nextseason-dev-dispatch", DLQ = "nextseason-dev-dispatch-dlq";
const PUBLIC = "nextseason-dev", PROVIDER = "nextseason-dev-provider";
const MIN = 60_000;
/** Shortens the waits when the drill itself is tried out locally. */
const DRY = process.env.DRILL_DRY_RUN === "1";
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
delete env.WRANGLER_CONFIG;

const log = (m) => console.log(`\n[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {}, failures = [];
const record = (key, value) => {
  results[key] = value;
  writeFileSync(RESULTS, JSON.stringify(results, null, 2));
  console.log(`  ${key}: ${JSON.stringify(value).slice(0, 700)}`);
};
const check = (ok, what) => {
  if (ok) console.log(`  ok: ${what}`);
  else { failures.push(what); console.log(`  FAIL: ${what}`); }
  return ok;
};

// The scripts run in a copy of Server/ that has the throwaway database IDs, so
// they are used exactly as they are, and no file in the repository changes.
const work = mkdtempSync(join(tmpdir(), "nextseason-drill-"));
const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { cwd: work, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28, ...options });
const wrangler = (args, options) => run("npx", ["wrangler", ...args], options);
const tryWrangler = (args, options) => {
  try { return wrangler(args, options); } catch (e) { return `${e.stdout ?? ""}${e.stderr ?? ""}`; }
};
async function sql(db, command) {
  for (let attempt = 1; ; attempt++) {
    try {
      return JSON.parse(wrangler(["d1", "execute", db, "--remote", "--json", `--command=${command}`])).at(-1)?.results ?? [];
    } catch (e) {
      // Only reads are repeated: a write may have been done.
      if (attempt === 4 || !/^\s*SELECT/i.test(command)) throw new Error(`sql: ${String(e.stdout || e.stderr || e.message).slice(0, 600)}`);
      await sleep(5000);
    }
  }
}
const one = async (db, command) => (await sql(db, command))[0] ?? {};
const lit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
/** Runs one of the repository's scripts. Returns its exit code and output. */
function script(path, args, input = "") {
  log(`${path} ${args.join(" ")}`);
  const r = spawnSync(join(work, path), args, { cwd: work, env, encoding: "utf8", input, maxBuffer: 1 << 26 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  return { code: r.status, out };
}
function must(path, args, input) {
  const r = script(path, args, input);
  if (r.code !== 0) throw new Error(`${path} ${args.join(" ")} failed (${r.code}): ${r.out.slice(-1500)}`);
  return r.out;
}
const runbook = (...args) => must("scripts/restore/runbook.sh", ["dev", ...args]);

// ------------------------------------------------------------------ what exists, what is ours, cleanup
/** Wrangler in an empty folder: no configuration there, so names decide. */
const plainCwd = mkdtempSync(join(tmpdir(), "nextseason-plain-"));
const plain = (...args) => {
  const r = spawnSync("npx", ["--prefix", SERVER, "wrangler", ...args], { cwd: plainCwd, env, encoding: "utf8" });
  return { ok: r.status === 0, stdout: r.stdout ?? "", out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
/** Everything with the drill's names. Throws if that can't be told. */
function existing() {
  const d1 = plain("d1", "list", "--json"), queues = plain("queues", "list");
  if (!d1.ok || !queues.ok) throw new Error("the databases or queues can't be listed");
  const found = JSON.parse(d1.stdout.slice(d1.stdout.indexOf("["))).filter((d) => [MAIN, JOURNAL].includes(d.name)).map((d) => ({ kind: "D1", name: d.name, id: d.uuid }));
  for (const name of [Q, DLQ]) if (new RegExp(`(^|[^\\w-])${name}($|[^\\w-])`, "m").test(queues.out)) found.push({ kind: "queue", name });
  for (const name of [PUBLIC, PROVIDER]) {
    const worker = plain("deployments", "list", "--name", name);
    if (worker.ok) found.push({ kind: "Worker", name });
    else if (!/does not exist|code: 10007/i.test(worker.out)) throw new Error(`can't tell whether the Worker ${name} exists`);
  }
  return found;
}
const list = (resources) => resources.map((r) => `${r.kind} ${r.name}`).join(", ");
let created = [];
/** Recorded before a queue or Worker is created, so an interrupted run knows it. */
function ours(kind, name, id) {
  created.push({ kind, name, id });
  writeFileSync(CREATED, JSON.stringify(created, null, 2));
}

let tail = null, tailWanted = false;
/** Deletes only what this drill recorded as its own. */
function cleanup() {
  tailWanted = false;
  tail?.kill();
  let left;
  try {
    log("Cleanup: deleting the drill's throwaway resources");
    const mine = (r) => created.some((c) => c.kind === r.kind && c.name === r.name && (r.kind !== "D1" || c.id === r.id));
    const found = existing();
    // A database that isn't ours means that somebody has set up a backend with
    // these names since. Then its Workers and queues aren't ours either.
    if (found.some((r) => r.kind === "D1" && !mine(r))) throw new Error(`a database isn't this drill's, so nothing was deleted: ${list(found)}`);
    const has = (kind, name) => found.some((r) => r.kind === kind && r.name === name && mine(r));
    for (const q of [Q, DLQ]) if (has("queue", q) && has("Worker", PUBLIC)) plain("queues", "consumer", "remove", q, PUBLIC);
    for (const w of [PROVIDER, PUBLIC]) if (has("Worker", w)) plain("delete", "--name", w, "--force");
    for (const q of [Q, DLQ]) if (has("queue", q)) plain("queues", "delete", q);
    for (const db of [MAIN, JOURNAL]) if (has("D1", db)) plain("d1", "delete", db, "-y");
    left = existing();
    console.log(left.length ? `  REMAINING: ${list(left)}` : "  nothing left");
    if (!left.length) rmSync(CREATED, { force: true });
  } catch (e) {
    console.log(`  REMAINING, cleanup stopped: ${e.message}`);
    left = [e];
  }
  rmSync(plainCwd, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  return left.length === 0;
}

// ------------------------------------------------------------------ files
/** The real replies, by size. The show IDs are the drill's own. */
const SHOWS = [
  { id: 101, name: "motd", folder: "results-2", episodes: "tvmaze-episodes-2.json" },
  { id: 102, name: "casa", folder: "results-2", episodes: "tvmaze-episodes-2.json" },
  { id: 103, name: "murdoch", folder: "results", episodes: "tvmaze-episodes.json" },
  { id: 104, name: "lasso", folder: "results", episodes: "tvmaze-episodes.json" },
  { id: 105, name: "simpsons", folder: "results", episodes: "tvmaze-episodes.json" },
];
const EXTRA = [ // made from The Simpsons
  { id: 106, name: "simpsons, second copy", imdb: "tt9000106" },
  { id: 107, name: "simpsons, third copy", imdb: "tt9000107" },
  { id: 108, name: "one season of 15 MB", imdb: "tt9000108" },
  { id: 109, name: "272 MB", imdb: "tt9000109" },
];
function prepareFiles() {
  const dir = join(work, "validation/drill-assets");
  mkdirSync(join(dir, "replies"), { recursive: true });
  mkdirSync(join(dir, "episodes"), { recursive: true });
  const services = new Map();
  const put = (show, text, episodes) => {
    const packed = gzipSync(text);
    show.mb = Math.round(Buffer.byteLength(text) / 1e5) / 10;
    writeFileSync(join(dir, `replies/${show.imdb}.json.gz`), packed);
    writeFileSync(join(dir, `episodes/${show.id}.json`), JSON.stringify(episodes.map(([season, number, name, airdate]) => ({ season, number, name, airdate }))));
    show.seasons = [...new Set(episodes.map((e) => e[0]))].map((number) => ({
      number, premiereDate: episodes.filter((e) => e[0] === number && e[3]).map((e) => e[3]).sort()[0] ?? null, endDate: null,
    }));
  };
  for (const show of SHOWS) {
    const text = readFileSync(join(PROBE, show.folder, `${show.name}.json`), "utf8");
    const episodes = JSON.parse(readFileSync(join(PROBE, show.episodes), "utf8"))[show.name];
    show.imdb = text.match(/"imdbId":\s*"(tt\d+)"/)[1];
    put(show, text, episodes);
    for (const [, country, list] of text.slice(0, 5e6).matchAll(/"([a-z]{2})":\s*\[(\{"service":\{"id":"[^"]+".*?)\]/g)) {
      const known = services.get(country) ?? services.set(country, new Set()).get(country);
      for (const [, id] of list.matchAll(/"service":\{"id":"([^"]+)"/g)) known.add(id);
    }
    if (show.name !== "simpsons") continue;
    const reply = JSON.parse(text);
    for (const extra of EXTRA) {
      const copy = { ...reply, id: `drill-${extra.id}`, imdbId: extra.imdb };
      if (extra.id === 108) {
        // Season 1 repeats its episodes until it has 15 MB; the limit is 16.
        const [first, ...rest] = reply.seasons;
        const unit = Buffer.byteLength(JSON.stringify(first.episodes));
        const times = Math.floor((15e6 - Buffer.byteLength(JSON.stringify({ ...first, episodes: [] }))) / unit);
        copy.seasons = [{ ...first, episodes: Array.from({ length: times }, () => first.episodes).flat() }, ...rest.slice(0, 3)];
      }
      // JSON.stringify can't build a string this long at once, so the seasons are written twice by hand.
      const { seasons, ...head } = copy;
      const body = seasons.map((s) => JSON.stringify(s)).join(",");
      put(extra, extra.id === 109
        ? Buffer.concat([JSON.stringify(head).slice(0, -1), `,"seasons":[`, body, ",", body, "]}"].map((s) => Buffer.from(s)))
        : `${JSON.stringify(head).slice(0, -1)},"seasons":[${body}]}`, episodes);
    }
  }
  writeFileSync(join(dir, "services.json.gz"), gzipSync(JSON.stringify(Object.fromEntries(
    [...services].map(([c, ids]) => [c, { countryCode: c, services: [...ids].map((id) => ({ id })) }])))));
  record("replies_mb", Object.fromEntries([...SHOWS, ...EXTRA].map((s) => [s.name, s.mb])));
}

// ------------------------------------------------------------------ the provider's runs
const runs = [];
let buffer = "";
/** Follows the provider Worker's log: outcome and CPU time of every run. */
function follow() {
  tailWanted = true;
  tail = spawn("npx", ["wrangler", "tail", PROVIDER, "--format", "json"], { cwd: work, env, stdio: ["ignore", "pipe", "ignore"] });
  tail.stdout.on("data", (d) => {
    buffer += d;
    // One JSON object after another, on one line or several.
    for (let from = 0, end; (end = buffer.indexOf("}\n", from)) >= 0;) {
      try {
        const e = JSON.parse(buffer.slice(buffer.indexOf("{"), end + 1));
        buffer = buffer.slice(end + 2);
        from = 0;
        const messages = (e.logs ?? []).flatMap((l) => l.message ?? []).map(String);
        runs.push({
          at: e.eventTimestamp, outcome: e.outcome, cpuMs: e.cpuTime ?? null, wallMs: e.wallTime ?? null,
          exceptions: (e.exceptions ?? []).map((x) => `${x.name}: ${x.message}`.slice(0, 200)),
          run: messages.find((m) => m.includes("motn_run"))?.slice(0, 300) ?? null,
        });
        writeFileSync(RUNS, JSON.stringify(runs, null, 1));
      } catch { from = end + 2; /* not complete yet */ }
    }
  });
  tail.on("exit", () => { if (tailWanted) setTimeout(() => tailWanted && follow(), 2000); });
}
const calls = async () => Number((await one(JOURNAL, `SELECT COUNT(*) AS n FROM drill_calls`)).n);
const quota = async () => ({
  main: await one(MAIN, `SELECT used, reserved, provider_used_seen AS seen, confirmed_at IS NOT NULL AS confirmed, reading_since IS NOT NULL AS unread FROM quota_buckets WHERE provider = 'motn' ORDER BY period_key DESC LIMIT 1`),
  journal: await one(JOURNAL, `SELECT used_high_water AS used, provider_used_seen AS seen FROM quota_checkpoints WHERE provider = 'motn' ORDER BY period_key DESC LIMIT 1`),
  motn: await one(JOURNAL, `SELECT used, granted FROM drill_motn`),
  state: await one(MAIN, `SELECT activated_at, restored_activation, stopped_reason FROM provider_state WHERE provider = 'motn'`),
});
const alerts = async () => (await sql(MAIN, `SELECT key FROM alerts WHERE state = 'open' AND key LIKE '%motn%' ORDER BY key`)).map((r) => r.key);

async function follower(show) {
  const now = Date.now(), device = crypto.randomUUID();
  const snapshot = { name: show.name.split(",")[0], status: "Running", broadcaster: null, imdb: show.imdb, firstEpisodes: {}, nextEpisode: null, derived: { kind: "returning" }, seasons: show.seasons };
  await sql(MAIN, `INSERT INTO installations (id, status, class, attestation_state, environment, key_id, credential_verifier,
      credential_generation, created_at, last_contact_at, app_transaction_id, projection_token, projection_due_at, country)
      VALUES (${lit(device)}, 'active', 'development', 'verified', 'dev', ${lit(`key-${device}`)}, ${lit(`drill-${device}`)}, 1, ${now}, ${now}, ${lit(`drill-${show.id}`)}, 'seed', NULL, 'US');
    INSERT INTO shows (id, validation, created_at, admitted_at) VALUES (${show.id}, 'valid', ${now}, ${now});
    INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, eligible, monitored_since)
      VALUES (${lit(device)}, ${show.id}, 'active', ${now}, 0, 0, 1, 1, ${now});
    INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, snapshot_hash, revision, observed_at, last_good_at,
      last_checked_at, last_validated_at, write_seq) VALUES (${show.id}, 'tvmaze', '', 1, ${lit(JSON.stringify(snapshot))}, 'h', 1, ${now}, ${now}, ${now}, ${now}, 1)`);
}
const askAgain = (ids) => sql(MAIN, `UPDATE motn_shows SET due_at = ${Date.now()}, asked_at = ${Date.now() - 86_400_000}, backoff_until = NULL, attempts = 0 WHERE show_id IN (${ids.join(",")})`);
/** Waits until these shows were answered after `since`, or a run ended badly. */
async function answered(ids, since, minutes = 5) {
  const deadline = Date.now() + minutes * MIN;
  while (Date.now() < deadline) {
    const rows = await sql(MAIN, `SELECT show_id, status, asked_at, unanswered FROM motn_shows WHERE show_id IN (${ids.join(",")})`);
    if (rows.length === ids.length && rows.every((r) => r.status === "ok" && r.asked_at >= since)) return true;
    if (runs.some((r) => r.at >= since && r.outcome !== "ok")) return false;
    await sleep(8000);
  }
  return false;
}
/** The run in which a lookup was made. The log can arrive late. */
async function runOf(since) {
  for (let i = 0; i < 6; i++) {
    const found = runs.filter((r) => r.at >= since - MIN && (r.outcome !== "ok" || /"requests":[1-9]/.test(r.run ?? ""))).at(-1);
    if (found) return found;
    await sleep(5000);
  }
  return null;
}
async function lookup(label, ids, first) {
  // Lookups are paced by the hour and the day. The drill has an hour in all, so
  // its earlier calls are moved into the past.
  await sql(MAIN, `UPDATE quota_reservations SET created_at = created_at - 172800000 WHERE provider = 'motn' AND state = 'committed'; UPDATE motn_shows SET first_asked_at = 0 WHERE first_asked_at IS NOT NULL`);
  const since = Date.now(), before = await calls();
  if (first) for (const s of [...SHOWS, ...EXTRA].filter((x) => ids.includes(x.id))) await follower(s);
  else await askAgain(ids);
  const ok = await answered(ids, since);
  await sleep(5000);
  const r = await runOf(since);
  record(label, { ok, calls: (await calls()) - before, outcome: r?.outcome ?? "not seen", cpuMs: r?.cpuMs ?? null, wallMs: r?.wallMs ?? null, exceptions: r?.exceptions ?? [] });
  return ok;
}

// ------------------------------------------------------------------ the drill
const anchorDay = ((new Date().getUTCDate() + 13) % 28) + 1; // far from today
const op = (...args) => script("scripts/ops/security-op.sh", ["dev", ...args]);

async function main() {
  log("1. Prepare the files and a copy of the server");
  cpSync(SERVER, work, { recursive: true, filter: (p) => !/\/(node_modules|\.wrangler)(\/|$)/.test(p.slice(SERVER.length)) });
  symlinkSync(join(SERVER, "node_modules"), join(work, "node_modules"));
  prepareFiles();

  log("2. Create throwaway resources and deploy both Workers");
  const idOf = (out) => out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
  const mainId = idOf(wrangler(["d1", "create", MAIN])), journalId = idOf(wrangler(["d1", "create", JOURNAL]));
  if (mainId) ours("D1", MAIN, mainId);
  if (journalId) ours("D1", JOURNAL, journalId);
  if (!mainId || !journalId) throw new Error("D1 create failed");
  for (const q of [Q, DLQ]) { ours("queue", q); wrangler(["queues", "create", q]); }
  for (const file of ["wrangler.jsonc", "wrangler.provider.jsonc"]) {
    let text = readFileSync(join(work, file), "utf8");
    const swap = (a, b) => { if (!text.includes(a)) throw new Error(`${file}: ${a} not found`); text = text.replace(a, b); };
    swap("00000000-0000-4000-8000-000000000241", mainId);
    swap("00000000-0000-4000-8000-000000000242", journalId);
    if (file === "wrangler.provider.jsonc") {
      swap(`"main": "src/provider.ts"`, `"main": "validation/provider-drill.ts", "assets": { "directory": "validation/drill-assets", "binding": "ASSETS" }`);
      swap(`"crons": ["*/2 * * * *", "*/15 * * * *"]`, `"crons": ["* * * * *"]`);
    }
    writeFileSync(join(work, file), text);
  }
  writeFileSync(join(work, "wrangler.real-provider.jsonc"), readFileSync(join(SERVER, "wrangler.provider.jsonc"), "utf8")
    .replace("00000000-0000-4000-8000-000000000241", mainId).replace("00000000-0000-4000-8000-000000000242", journalId));
  wrangler(["d1", "migrations", "apply", MAIN, "--remote"]);
  wrangler(["d1", "migrations", "apply", JOURNAL, "--remote"]);
  await sql(JOURNAL, `CREATE TABLE drill_motn (used INTEGER, granted INTEGER, anchor_day INTEGER); CREATE TABLE drill_calls (at INTEGER, path TEXT);
    INSERT INTO drill_motn VALUES (47, 1000, ${anchorDay})`);
  ours("Worker", PUBLIC); ours("Worker", PROVIDER);
  wrangler(["deploy"]);
  wrangler(["deploy", "-c", "wrangler.provider.jsonc"]);
  follow();
  // New cron triggers can take up to 15 minutes to start.
  const started = async () => Number((await one(MAIN, `SELECT COUNT(*) AS n FROM heartbeats`)).n) > 0 && runs.length > 0;
  for (const end = Date.now() + 20 * MIN; Date.now() < end && !(await started());) await sleep(10_000);
  check(await started(), "the cron triggers of both Workers have started");

  log("3. First activation with the handover script (a made-up key)");
  if (op("config-set", "motn_cycle_anchor_day", String(anchorDay)).code !== 0) throw new Error("config-set failed");
  const early = op("config-set", "motn_enabled", "1");
  check(early.code !== 0 && early.out.includes("not_activated"), "MotN can't be switched on before it is activated");
  must("scripts/ops/motn-handover.sh", ["first", "dev", "47"], "drill-not-a-key\n");
  await sleep(DRY ? 1000 : 70_000); // the Worker's config cache

  log("4. Real replies, one per run (P3-49)");
  for (const show of SHOWS) check(await lookup(`reply_${show.name}`, [show.id], true), `${show.name} (${show.mb} MB) read and stored`);
  const stored = await sql(MAIN, `SELECT p.show_id, LENGTH(p.snapshot_json) + LENGTH(p.classifier_json) AS bytes FROM provider_snapshots p WHERE p.provider = 'motn' ORDER BY p.show_id`);
  record("stored_bytes", Object.fromEntries(stored.map((r) => [r.show_id, r.bytes])));
  let q = await quota();
  record("quota_before", q);
  check(q.main.used === q.motn.used && q.journal.used >= q.motn.used && q.main.confirmed === 1, "both databases have MotN's count");

  log("5. Restore (P3-152, P3-153): a count and a stop that only the lost data had");
  const before = q;
  const saved = await one(JOURNAL, `SELECT used_high_water, provisional_high_water, provider_used_seen FROM quota_checkpoints WHERE provider = 'motn'`);
  const bookmark = JSON.parse(wrangler(["d1", "time-travel", "info", MAIN, "--json"])).bookmark;
  if (!bookmark) throw new Error("no bookmark");
  await sleep(DRY ? 1000 : 10_000);
  await sql(JOURNAL, `UPDATE drill_motn SET used = 400, granted = 500`);
  await askAgain([101]);
  for (const end = Date.now() + 4 * MIN; Date.now() < end && !(await quota()).state.stopped_reason;) await sleep(8000);
  q = await quota();
  record("quota_lost", q);
  check(q.state.stopped_reason === "granted_lower" && q.main.used === 401, "the smaller plan stopped MotN, with the higher count saved");
  // As if the journal couldn't be written at that moment.
  await sql(JOURNAL, `UPDATE quota_checkpoints SET used_high_water = ${saved.used_high_water}, provisional_high_water = ${saved.provisional_high_water}, provider_used_seen = ${saved.provider_used_seen} WHERE provider = 'motn'`);
  await sql(JOURNAL, `UPDATE drill_motn SET granted = 1000`);

  const rid = crypto.randomUUID();
  runbook("1", rid);
  const atMaintenance = await calls();
  if (DRY) await sql(JOURNAL, `UPDATE flags SET drain_started_at = drain_started_at - 660000 WHERE id = 1`);
  else { log("Drain: waiting 11.5 minutes"); await sleep(690_000); }
  runbook("2", rid, bookmark);
  q = await quota();
  record("quota_restored", q);
  check(q.main.used === before.main.used && !q.state.stopped_reason && q.state.activated_at, "the restored database knows neither the count nor the stop");
  runbook("3", rid);
  runbook("4", rid);
  for (const end = Date.now() + 15 * MIN; Date.now() < end && (await one(JOURNAL, `SELECT replay_state AS s FROM flags WHERE id = 1`)).s !== "done";) await sleep(15_000);
  runbook("4", rid, "--replayed");
  runbook("5", rid);
  const step6 = runbook("6", rid);
  check(step6.includes("motn-handover.sh restored dev"), "runbook step 6 says how to go on");
  runbook("7", rid);
  check((await calls()) === atMaintenance, "no call during the restore");

  log("6. MotN stays off until its usage is confirmed");
  q = await quota();
  record("quota_waiting", { ...q, motn_enabled: (await one(MAIN, `SELECT value FROM config WHERE key = 'motn_enabled'`)).value });
  check(q.state.activated_at === null && q.state.restored_activation === before.state.activated_at, "the activation is on hold");
  check((await alerts()).includes("motn_waits_after_restore"), "the alert is open");
  await askAgain([101]);
  await sleep((DRY ? 1.5 : 4) * MIN);
  check((await calls()) === atMaintenance, "no call although motn_enabled is on and a lookup is due");
  const on = op("config-set", "motn_enabled", "1");
  check(on.code !== 0 && on.out.includes("not_activated"), "switching on is refused");
  const period = (await one(MAIN, `SELECT period_key AS k FROM quota_buckets WHERE provider = 'motn' ORDER BY period_key DESC LIMIT 1`)).k;
  op("config-set", "motn_enabled", "0");
  const again = op("motn-activate", period, "10", "first");
  check(again.code !== 0 && again.out.includes("waits_after_restore"), "another first activation is refused");

  log("7. Confirmed with the dashboard's figure");
  await sql(MAIN, `UPDATE motn_shows SET due_at = NULL, asked_at = ${Date.now()}`); // so no lookup changes the count before it is read
  must("scripts/ops/motn-handover.sh", ["restored", "dev", "401"]);
  q = await quota();
  record("quota_confirmed", q);
  check(q.main.used === 401 && q.journal.used === 401, "both databases have the confirmed figure");
  check(q.state.activated_at === before.state.activated_at && !(await alerts()).includes("motn_waits_after_restore"), "activation time kept, alert resolved");
  await sleep(DRY ? 1000 : 70_000);
  check(await lookup("after_restore", [101], false), "MotN is asked again");
  q = await quota();
  record("quota_after", q);
  check(q.main.confirmed === 1 && q.main.used === q.motn.used && q.journal.used >= q.motn.used, "the first reply confirmed the period");
  check(!runs.some((r) => r.outcome !== "ok"), "no run ended badly so far");

  log("8. The heaviest run: three replies of 136 MB");
  for (const s of EXTRA.slice(0, 2)) await lookup(`first_${s.id}`, [s.id], true);
  const three = await lookup("three_large_replies", [105, 106, 107], false);
  check(three, "three replies of 136 MB in one run or in runs right after each other");

  log("9. Room above the largest reply (for information, not a pass or fail)");
  for (const s of EXTRA.slice(2)) {
    await lookup(`limit_${s.name}`, [s.id], true);
    // If the run was ended, free the account for the next try.
    await sql(MAIN, `UPDATE quota_buckets SET reading_since = NULL, recovering = 0; UPDATE provider_state SET lease_owner = NULL, lease_until = NULL`);
    await sql(MAIN, `UPDATE shows SET validation = 'invalid' WHERE id = ${s.id}`);
  }
  record("dispatch_runs", await sql(MAIN, `SELECT * FROM heartbeats ORDER BY name`));

  log("10. Giving up the account");
  const left = script("scripts/ops/motn-handover.sh", ["leave", "dev"]);
  check(left.code === 0 && /Handover record: \d{4}-\d{2}@\d+:\d+:\d+/.test(left.out), "leave prints the handover record");
  check(!/MOTN_API_KEY/.test(tryWrangler(["secret", "list", "--config", "wrangler.provider.jsonc"])), "the key is deleted");
  // Everything above ran in the drill's entry point. MotN and TVMaze are off now,
  // so the real one can be uploaded without a request leaving it.
  let deployed = true;
  try { wrangler(["deploy", "-c", "wrangler.real-provider.jsonc"]); } catch (e) { deployed = false; console.log(String(e.stderr).slice(0, 800)); }
  check(deployed, "the real provider Worker can be deployed");
  record("failures", failures);
}

// ------------------------------------------------------------------ start
const stop = (code, message) => {
  console.error(message);
  for (const dir of [plainCwd, work]) rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
if (process.argv.includes("--cleanup-only")) {
  if (!existsSync(CREATED)) stop(1, "No drill from this folder left anything behind (validation/drill-p3-created.json is missing). Nothing was deleted.");
  created = JSON.parse(readFileSync(CREATED, "utf8"));
  process.exit(cleanup() ? 0 : 1);
}
if (!PROBE || !existsSync(join(PROBE, "results/simpsons.json"))) stop(2, "Give the motn-probe folder with the saved replies.");
// Before anything is created: what exists already isn't this drill's to replace or delete.
let there;
try { there = existing(); } catch (e) { stop(1, `Not started: ${e.message}`); }
if (there.length) stop(1, `Not started, because these exist already: ${list(there)}. If an earlier drill left them, run with --cleanup-only first.`);
for (const file of [RESULTS, RUNS, CREATED]) rmSync(file, { force: true });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { cleanup(); process.exit(130); });
let exitCode = 1;
try {
  await main();
  exitCode = failures.length ? 1 : 0;
  log(`Done: ${failures.length} failure(s). Results in validation/drill-p3-results.json.`);
} catch (e) {
  console.error(`\nABORTED: ${e.message}`);
  record("aborted", String(e.message).slice(0, 1500));
} finally {
  if (!cleanup()) exitCode = 1;
}
process.exit(exitCode);
