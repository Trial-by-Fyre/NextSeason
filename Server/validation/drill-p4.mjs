#!/usr/bin/env node
// Hosted validation for Phase 4 (#27, V-1, P4-35, P4-63). Owner-run, with the
// owner's approval. It CREATES throwaway Cloudflare resources
// (nextseason-dev-main/-journal D1, nextseason-dev-dispatch/-dlq queues, the
// Workers nextseason-dev and nextseason-dev-push), checks:
//   1. real alerts to one test phone through Apple's sandbox, and how long each takes;
//   2. 1,000 recipients within 5 minutes, with a premiere alert arriving in the
//      middle. These phones are made up and answered inside the Worker;
//   3. one Apple sign-in token shared by all runs, renewed on time, over 70 minutes;
//   4. the CPU time of the largest catch-ups (POST /v1/reconcile, limit 300 ms);
// then DELETES everything. Takes about 1 hour 45 minutes. At most 30 requests
// reach Apple, all for the one phone, which shows them as a few notifications
// that replace each other. TVMaze and MotN are never asked.
//
// Usage (from Server/, wrangler logged in, Node 20+):
//   node validation/drill-p4.mjs --key-id ID --key-file PATH --token-file PATH
//   node validation/drill-p4.mjs --cleanup-only        delete leftovers
// The key must be valid for Apple's sandbox, the token file is the sandbox test
// app's (Experiments/CloudflareMonitoring/apns). Both go to the push Worker as
// secrets over standard input, are never printed, and are deleted with it.
// Results: validation/drill-p4-results.json (not committed). It refuses to start
// if any resource with these names exists, and deletes only what it recorded as
// its own in validation/drill-p4-created.json.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as seed from "./push-drill-seed.mjs";

const { values: given } = parseArgs({
  options: { "key-id": { type: "string" }, "key-file": { type: "string" }, "token-file": { type: "string" }, "cleanup-only": { type: "boolean" } },
});
const SERVER = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const RESULTS = join(SERVER, "validation/drill-p4-results.json");
const CREATED = join(SERVER, "validation/drill-p4-created.json");
const MAIN = "nextseason-dev-main", JOURNAL = "nextseason-dev-journal";
const Q = "nextseason-dev-dispatch", DLQ = "nextseason-dev-dispatch-dlq";
const PUBLIC = "nextseason-dev", PUSH = "nextseason-dev-push";
const TOPIC = "com.TrialByFyre.NextSeason.APNsSandbox";
const REAL_LIMIT = 30;
const MIN = 60_000;
/** Shortens the waits when the drill itself is tried out locally. */
const DRY = process.env.DRILL_DRY_RUN === "1";
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
delete env.WRANGLER_CONFIG;

const log = (m) => console.log(`\n[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {}, failures = [], inconclusive = [];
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

/** A check that needs a measurement. Without it, it is inconclusive, never passed. */
const measured = (have, ok, what) => {
  if (have) return check(ok, what);
  inconclusive.push(what);
  console.log(`  INCONCLUSIVE, not everything was measured: ${what}`);
  return false;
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
  for (const name of [PUBLIC, PUSH]) {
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

const tails = [];
let tailWanted = false;
/** Deletes only what this drill recorded as its own. */
function cleanup() {
  tailWanted = false;
  for (const t of tails) t.kill();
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
    for (const w of [PUSH, PUBLIC]) if (has("Worker", w)) plain("delete", "--name", w, "--force");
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

// ------------------------------------------------------------------ what happened
const runs = { [PUBLIC]: [], [PUSH]: [] };
/** Follows a Worker's log: outcome and CPU time of every run. */
function follow(worker) {
  tailWanted = true;
  let buffer = "";
  const tail = spawn("npx", ["wrangler", "tail", worker, "--format", "json"], { cwd: work, env, stdio: ["ignore", "pipe", "ignore"] });
  tails.push(tail);
  tail.stdout.on("data", (d) => {
    buffer += d;
    // One JSON object after another, on one line or several.
    for (let from = 0, end; (end = buffer.indexOf("}\n", from)) >= 0;) {
      try {
        const e = JSON.parse(buffer.slice(buffer.indexOf("{"), end + 1));
        buffer = buffer.slice(end + 2);
        from = 0;
        // Only the path: nothing from a request's headers is kept.
        runs[worker].push({
          at: e.eventTimestamp, outcome: e.outcome, cpuMs: typeof e.cpuTime === "number" ? e.cpuTime : null, wallMs: e.wallTime ?? null,
          // What tells which request or which run of the sender this was.
          tag: e.event?.request?.url ? new URL(e.event.request.url).searchParams.get("drill") : null,
          scheduled: e.event?.scheduledTime ?? null,
          exceptions: (e.exceptions ?? []).map((x) => `${x.name}: ${x.message}`.slice(0, 200)),
        });
      } catch { from = end + 2; /* not complete yet */ }
    }
  });
  tail.on("exit", () => { if (tailWanted) setTimeout(() => tailWanted && follow(worker), 2000); });
}
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? null;
const most = (list) => (list.length ? Math.max(...list) : null);

/** The alerts of one show, by what became of them. */
const states = async (show) => Object.fromEntries(
  (await sql(MAIN, `SELECT state || COALESCE(':' || reason, '') AS s, COUNT(*) AS n FROM deliveries WHERE show_id = ${show} GROUP BY 1`)).map((r) => [r.s, Number(r.n)]));
async function settled(show, count, minutes) {
  for (const end = Date.now() + minutes * MIN; ;) {
    const now = await states(show);
    const open = (now.pending ?? 0) + (now.submitting ?? 0);
    const total = Object.values(now).reduce((a, b) => a + b, 0);
    if (total >= count && open === 0) return now;
    if (Date.now() > end) return now;
    await sleep(5000);
  }
}
const drillRuns = async (since) => (await sql(JOURNAL, `SELECT * FROM drill_runs WHERE at >= ${since} ORDER BY at`)).map((r) => ({ ...r, real: JSON.parse(r.real) }));
const databaseNow = async () => Number((await one(MAIN, `SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now`)).now);

// ------------------------------------------------------------------ the drill
async function main() {
  log("1. Create throwaway resources and deploy both Workers");
  cpSync(SERVER, work, { recursive: true, filter: (p) => !/\/(node_modules|\.wrangler)(\/|$)/.test(p.slice(SERVER.length)) });
  symlinkSync(join(SERVER, "node_modules"), join(work, "node_modules"));
  const idOf = (out) => out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
  const mainId = idOf(wrangler(["d1", "create", MAIN]));
  if (mainId) ours("D1", MAIN, mainId);
  const journalId = idOf(wrangler(["d1", "create", JOURNAL]));
  if (journalId) ours("D1", JOURNAL, journalId);
  if (!mainId || !journalId) throw new Error("D1 create failed");
  for (const q of [Q, DLQ]) { ours("queue", q); wrangler(["queues", "create", q]); }
  for (const file of ["wrangler.jsonc", "wrangler.push.jsonc"]) {
    let text = readFileSync(join(work, file), "utf8");
    const swap = (a, b) => { if (!text.includes(a)) throw new Error(`${file}: ${a} not found`); text = text.replace(a, b); };
    swap("00000000-0000-4000-8000-000000000241", mainId);
    swap("00000000-0000-4000-8000-000000000242", journalId);
    if (file === "wrangler.jsonc") swap(`"workers_dev": false`, `"workers_dev": true`); // the catch-ups come over the network
    else {
      swap(`"main": "src/push.ts"`, `"main": "validation/push-drill.ts"`);
      swap(`"BUNDLE_ID": "com.TrialByFyre.NextSeason"`, `"BUNDLE_ID": "${TOPIC}"`);
    }
    writeFileSync(join(work, file), text);
  }
  wrangler(["d1", "migrations", "apply", MAIN, "--remote"]);
  wrangler(["d1", "migrations", "apply", JOURNAL, "--remote"]);
  await sql(JOURNAL, seed.journalTables(REAL_LIMIT));
  await sql(MAIN, seed.settings);
  ours("Worker", PUBLIC);
  const url = wrangler(["deploy"]).match(/https?:\/\/[a-z0-9.:-]*(workers\.dev|localhost:\d+)/)?.[0];
  if (!url) throw new Error("the public Worker has no address");
  ours("Worker", PUSH);
  wrangler(["deploy", "-c", "wrangler.push.jsonc"]);
  for (const [name, value] of [["APNS_KEY_ID", given["key-id"]], ["APNS_PRIVATE_KEY", key], ["APNS_DEVICE_TOKEN", phone]]) {
    wrangler(["secret", "put", name, "-c", "wrangler.push.jsonc"], { input: value });
  }
  follow(PUBLIC);
  follow(PUSH);
  // New cron triggers can take up to 15 minutes to start.
  const started = async () => (await sql(MAIN, `SELECT name FROM heartbeats WHERE name IN ('dispatch', 'push')`)).length === 2;
  for (const end = Date.now() + 20 * MIN; Date.now() < end && !(await started());) await sleep(10_000);
  if (!check(await started(), "the cron triggers of both Workers have started")) throw new Error("the cron triggers didn't start");
  const followed = Date.now();

  log("2. 18 real alerts to the test phone");
  const begin = await databaseNow();
  const [one18] = seed.ahead([2], begin);
  await sql(MAIN, `${seed.show(201, "Drill one", [one18], begin)}; ${seed.followers(201, 18, seed.REAL, begin)}; ${seed.event("drill-1", 201, "Drill one", "season_scheduled", one18, begin)}`);
  record("real_alerts", await settled(201, 18, 6));
  const real = (await drillRuns(begin)).flatMap((r) => r.real);
  record("apple_ms", { requests: real.length, median: median(real.map((r) => r.ms)), most: most(real.map((r) => r.ms)), all: real.map((r) => r.ms), statuses: [...new Set(real.map((r) => r.status))] });
  if (!check((await states(201)).apns_accepted === 18, "Apple accepted all 18")) {
    record("refusals", await sql(MAIN, `SELECT outcome, http_status, reason, COUNT(*) AS n FROM delivery_attempts GROUP BY 1, 2, 3`));
    throw new Error("Apple doesn't accept the alerts, so the rest would say nothing");
  }

  log("3. 1,000 made-up recipients, with a premiere alert in the middle (P4-35)");
  // As slow as the slower half of Apple's answers, so the speed isn't flattered.
  await sql(JOURNAL, `UPDATE drill_push SET standin_ms = ${Math.max(50, [...real.map((r) => r.ms)].sort((a, b) => a - b)[Math.floor(real.length * 0.75)])}`);
  const seeded = await databaseNow(), crowd = DRY ? 200 : 1000;
  const [date2] = seed.ahead([2], seeded), premiere = seed.soon(seeded);
  await sql(MAIN, `${seed.show(202, "Drill two", [date2], seeded)}; ${seed.followers(202, crowd, seed.MADE_UP, seeded)}`);
  await sql(MAIN, `${seed.show(203, "Drill three", [premiere], seeded)}; ${seed.followers(203, 1, seed.MADE_UP, seeded)}`);
  const created = await databaseNow();
  await sql(MAIN, seed.event("drill-2", 202, "Drill two", "season_scheduled", date2, created));
  for (const end = Date.now() + 5 * MIN; Date.now() < end && ((await states(202)).apns_accepted ?? 0) < (DRY ? 1 : 100);) await sleep(2000);
  const middle = await databaseNow();
  await sql(MAIN, seed.event("drill-3", 203, "Drill three", "season_premiering", premiere, middle));
  const crowdStates = await settled(202, crowd, 15);
  const premiereStates = await settled(203, 1, 5);
  const times = await one(MAIN, `SELECT MIN(a.started_at) AS first, MAX(a.finished_at) AS last FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id WHERE d.show_id = 202`);
  const order = await one(MAIN, `SELECT d.created_at AS made, a.started_at AS sent,
      (SELECT COUNT(*) FROM delivery_attempts b JOIN deliveries c ON c.id = b.delivery_id WHERE c.show_id = 202 AND b.started_at > d.created_at AND b.started_at < a.started_at) AS before,
      (SELECT COUNT(*) FROM delivery_attempts b JOIN deliveries c ON c.id = b.delivery_id WHERE c.show_id = 202 AND b.started_at > a.started_at) AS after
    FROM deliveries d JOIN delivery_attempts a ON a.delivery_id = d.id WHERE d.show_id = 203`);
  const crowdRuns = await drillRuns(created);
  record("crowd", {
    states: crowdStates, seconds_to_first: (times.first - created) / 1000, seconds_to_last: (times.last - created) / 1000,
    runs: crowdRuns.map((r) => ({ seconds: r.ms / 1000, requests: r.requests, queries: r.queries, ms_per_group: Math.round(r.ms / Math.ceil(r.requests / 6)) })),
  });
  record("premiere", { states: premiereStates, seconds: (order.sent - middle) / 1000, others_sent_while_it_waited: order.before, others_sent_after_it: order.after });
  check(crowdStates.apns_accepted === crowd, "every recipient's alert was sent exactly once");
  check((times.last - created) <= 5 * MIN, "the last one within 5 minutes of the event");
  check(premiereStates.apns_accepted === 1 && order.before <= 12, "the premiere alert was sent next");
  check(order.after > 0 || DRY, "it arrived while others were still waiting");

  log("4. Catch-ups with very large data (P4-63)");
  const secret = randomBytes(32), watcher = crypto.randomUUID(), ids = Array.from({ length: 200 }, (_, i) => 1001 + i);
  const verifier = createHash("sha256").update("nsc-v1:").update(secret).digest("hex");
  const now = await databaseNow();
  await sql(MAIN, seed.watcher(watcher, verifier, ids, now));
  for (let i = 0; i < 200; i += 25) await sql(MAIN, seed.availability(ids.slice(i, i + 25), 8, now));
  await sql(MAIN, `UPDATE config SET value = '1' WHERE key IN ('tvmaze_enabled', 'motn_enabled')`); // the provider Worker doesn't exist here
  await sleep(70_000); // the Worker's config cache, or its answers would lack the offers
  /** Six measured requests. `wanted` says what every answer must hold, so that
   *  a small answer can't pass for a large one. */
  const catchUp = async (label, change, wanted) => {
    const answers = [];
    const ask = async () => {
      const t = Date.now(), tag = `${label}-${answers.length + 1}`;
      const r = await fetch(`${url}/v1/reconcile?drill=${tag}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer nsc_${watcher}.${secret.toString("base64url")}` },
        body: JSON.stringify({ epoch: 1, country: "US", shows: ids.map((tvmazeId) => ({ tvmazeId, after: 0, availabilityAfter: 0, ...change })) }),
      });
      const text = await r.text();
      const shows = r.status === 200 ? JSON.parse(text).shows : [];
      const ok = shows.filter((s) => s.status === "ok"), states = ok.filter((s) => s.state).map((s) => s.state);
      const offers = states.map((s) => s.availability.seasons.reduce((n, season) => n + season.offers.length, 0));
      answers.push({
        tag, status: r.status, kb: Math.round(Buffer.byteLength(text) / 1024), ms: Date.now() - t,
        holds: {
          shows: shows.length, ok: ok.length, deferred: shows.filter((s) => s.status === "deferred").length,
          events: ok.reduce((n, s) => n + s.events.length, 0), states: states.length,
          full_states: states.filter((s, i) => s.seasons.list.length === 12 && s.availability.seasons.length === 12 && offers[i] >= 12 * 8).length,
          large_states: offers.filter((n) => n === 12 * 75).length,
        },
      });
      await sleep(1500);
    };
    // Each request is found in the log by its own tag. Cloudflare's log can be
    // late or miss one, so more are sent, at most 12, until six are measured.
    const seen = () => answers.flatMap((a) => runs[PUBLIC].filter((r) => r.tag === a.tag && r.cpuMs !== null).slice(0, 1));
    for (let round = 0; round < 2 && seen().length < 6; round++) {
      for (let i = 0; i < 6; i++) await ask();
      for (let i = 0; i < (DRY ? 2 : 12) && seen().length < answers.length; i++) await sleep(DRY ? 1000 : 5000);
    }
    const cpu = seen().map((r) => r.cpuMs), { tag: _, ...last } = answers.at(-1);
    record(label, { cpu_ms: cpu, requests: answers.length, ...last, statuses: [...new Set(answers.map((a) => a.status))], slowest_ms: most(answers.map((a) => a.ms)) });
    check(answers.every((a) => a.status === 200 && a.kb <= 1024), `${label}: answered, at most 1 MB`);
    check(answers.every((a) => a.holds.shows === 200 && wanted(a.holds, a.kb)), `${label}: every answer held the expected shows, events and states`);
    measured(cpu.length >= 6, most(cpu) < 300 && seen().every((r) => r.outcome === "ok"), `${label}: within 300 ms of CPU`);
  };
  await catchUp("nothing_new", {}, (h) => h.ok === 200 && h.events === 0 && h.states === 0);
  // 50 states and 500 events are the most that one answer may hold.
  await catchUp("states", { wantState: true }, (h) => h.ok === 50 && h.deferred === 150 && h.events === 0 && h.full_states === 50);
  for (let i = 0; i < 200; i += 50) await sql(MAIN, seed.history(ids.slice(i, i + 50), 10, now));
  await catchUp("events_and_states", { wantState: true }, (h) => h.ok === 50 && h.deferred === 150 && h.events === 500 && h.full_states === 50);
  for (let i = 0; i < 20; i += 5) await sql(MAIN, seed.availability(ids.slice(i, i + 5), 75, now));
  // Here the answer's size is the limit.
  await catchUp("1_mb_per_show", { wantState: true }, (h, kb) => kb > 900 && h.ok > 20 && h.ok + h.deferred === 200 && h.events === 10 * h.ok && h.full_states === h.ok && h.large_states === 20);
  await sql(MAIN, `UPDATE config SET value = '0' WHERE key IN ('tvmaze_enabled', 'motn_enabled')`);

  log("5. One real alert every 10 minutes, until the sign-in token has been renewed");
  const signed = async () => Number((await one(MAIN, `SELECT provider_token_at AS at FROM push_state`)).at);
  const signedAt = [await signed()];
  const numbers = [2, 3, 4, 5, 6, 7, 8], from = await databaseNow(), seasons = seed.ahead(numbers, from);
  await sql(MAIN, `${seed.show(204, "Drill four", seasons, from)}; ${seed.followers(204, 1, seed.REAL, from)}`);
  const until = begin + 70 * MIN;
  let sent = 0;
  for (const season of seasons) {
    await sql(MAIN, seed.event(`drill-4-${season[0]}`, 204, "Drill four", "season_scheduled", season, await databaseNow()));
    sent++;
    await settled(204, sent, 4);
    const at = await signed();
    if (at !== signedAt.at(-1)) signedAt.push(at);
    if (Date.now() >= until || DRY) break;
    await sleep(Math.max(0, Math.min(10 * MIN, until - Date.now())));
  }
  const hour = await states(204), push = await one(MAIN, `SELECT paused_until, pauses, fault_code FROM push_state`);
  record("hour", { states: hour, minutes: Math.round((Date.now() - begin) / MIN), renewals_after_minutes: signedAt.slice(1).map((at, i) => Math.round((at - signedAt[i]) / MIN)), push });
  check(hour.apns_accepted === sent, "Apple accepted every alert over the hour");
  check(DRY || signedAt.length === 2, "the sign-in token was renewed exactly once");
  check(push.paused_until === null && push.fault_code === null, "Apple never complained about the token");

  const all = await drillRuns(0);
  await sleep(DRY ? 0 : 15_000);
  record("real_requests", all.flatMap((r) => r.real).length);
  // Every run that sent something must be found in Cloudflare's log.
  const cpuOf = (r) => runs[PUSH].find((t) => t.scheduled === r.scheduled && t.cpuMs !== null)?.cpuMs ?? null;
  for (let i = 0; i < 12 && all.some((r) => cpuOf(r) === null); i++) await sleep(DRY ? 200 : 5000);
  const pushCpu = all.map(cpuOf).filter((ms) => ms !== null);
  record("push_cpu", { runs: all.length, measured: pushCpu.length, most_ms: most(pushCpu), median_ms: median(pushCpu), limit_ms: 10_000 });
  measured(all.length > 0 && pushCpu.length === all.length, most(pushCpu) < 10_000, "push runs stayed within their CPU limit");
  // Both databases together. A run may start 200 groups of 6 (design §2.1).
  const groups = (r) => Math.ceil(r.requests / 6), large = all.filter((r) => groups(r) >= 20);
  const queries = most(all.map((r) => r.queries)), atLimit = most(large.map((r) => Math.round((r.queries / groups(r)) * 200)));
  record("queries", { most_in_one_run: queries, at_200_groups: atLimit, planned: 2000, allowed: 10_000 });
  measured(atLimit !== null, queries <= 2000 && atLimit <= 2000, "a full push run stays within the planned 2,000 database queries");
  // Runs that the log missed could have ended badly, so most minutes must be there.
  const minutes = Math.floor((Date.now() - followed) / MIN);
  for (const worker of [PUBLIC, PUSH]) {
    const logged = new Set(runs[worker].filter((r) => r.scheduled !== null).map((r) => Math.floor(r.scheduled / MIN))).size;
    record(`${worker}_minutes`, { logged, of: minutes });
    measured(logged >= 1 && logged >= minutes * 0.9, !runs[worker].some((r) => r.outcome !== "ok"), `no run of ${worker} ended badly`);
  }
  record("bad_runs", Object.values(runs).flat().filter((r) => r.outcome !== "ok"));
  record("alerts", (await sql(MAIN, `SELECT key, state FROM alerts ORDER BY key`)).map((a) => `${a.key} (${a.state})`));
  record("failures", failures);
  record("inconclusive", inconclusive);
}

// ------------------------------------------------------------------ start
const stop = (code, message) => {
  console.error(message);
  for (const dir of [plainCwd, work]) rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
if (given["cleanup-only"]) {
  if (!existsSync(CREATED)) stop(1, "No drill from this folder left anything behind (validation/drill-p4-created.json is missing). Nothing was deleted.");
  created = JSON.parse(readFileSync(CREATED, "utf8"));
  process.exit(cleanup() ? 0 : 1);
}
// Everything that can be wrong is looked at before anything is created.
let key, phone;
try {
  key = readFileSync(given["key-file"], "utf8");
  createPrivateKey(key);
  phone = readFileSync(given["token-file"], "utf8").trim();
} catch { stop(2, "Give --key-id, --key-file (Apple's .p8 file) and --token-file (the test phone's token)."); }
if (!/^[A-Z0-9]{10}$/.test(given["key-id"] ?? "") || !/^[0-9a-f]{64,200}$/i.test(phone)) stop(2, "The key ID or the phone's token doesn't look right.");
let there;
try { there = existing(); } catch (e) { stop(1, `Not started: ${e.message}`); }
if (there.length) stop(1, `Not started, because these exist already: ${list(there)}. If an earlier drill left them, run with --cleanup-only first.`);
for (const file of [RESULTS, CREATED]) rmSync(file, { force: true });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { cleanup(); process.exit(130); });
let exitCode = 1;
try {
  await main();
  exitCode = failures.length + inconclusive.length ? 1 : 0;
  log(`Done: ${failures.length} failure(s), ${inconclusive.length} inconclusive. Results in validation/drill-p4-results.json.`);
} catch (e) {
  console.error(`\nABORTED: ${e.message}`);
  record("aborted", String(e.message).slice(0, 1500));
} finally {
  if (!cleanup()) exitCode = 1;
}
process.exit(exitCode);
