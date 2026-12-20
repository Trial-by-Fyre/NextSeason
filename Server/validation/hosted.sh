#!/usr/bin/env bash
# Hosted validation for Phase 1 (design §10, matrix rows marked H). Owner-run,
# with the owner's approval: it CREATES throwaway Cloudflare resources
# (nextseason-dev-main/-journal D1, nextseason-dev-dispatch/-dlq queues, the
# nextseason-dev Worker), runs the checks, then DELETES them all.
# Takes about 45 minutes (an 11-minute drain and queue retry delays).
#
# Usage (from Server/, wrangler logged in): validation/hosted.sh
# Results: validation/results.json (not committed). Run validation/hosted.sh
# --cleanup-only to delete leftovers from an interrupted run.
set -uo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false CI=1
cfg=validation/wrangler.validation.jsonc
results=validation/results.json
main=nextseason-dev-main; journal=nextseason-dev-journal
q=nextseason-dev-dispatch; dlq=nextseason-dev-dispatch-dlq
wr() { npx wrangler "$@"; }
q() { # sql field: one value from the remote main DB
  jget "$(wr d1 execute "$main" --remote --json -c "$cfg" --command="$1" 2>/dev/null || echo "[]")" "0.results.0.$2"
}
log() { printf '\n[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

cleanup() {
  log "Cleanup: deleting every throwaway resource"
  # Consumers first (the Worker delete is refused while it consumes a queue).
  wr queues consumer remove "$q" nextseason-dev 2>&1 | tail -1
  wr queues consumer remove "$dlq" nextseason-dev 2>&1 | tail -1
  wr delete --name nextseason-dev --force 2>&1 | tail -2
  wr queues delete "$q" 2>&1 | tail -1
  wr queues delete "$dlq" 2>&1 | tail -1
  # Delete D1 by name from outside Server/, so wrangler.jsonc's placeholder
  # IDs aren't used.
  (cd "$(mktemp -d)" && npx --prefix "$OLDPWD" wrangler d1 delete "$main" -y 2>&1 | tail -1 &&
    npx --prefix "$OLDPWD" wrangler d1 delete "$journal" -y 2>&1 | tail -1)
  rm -f "$cfg"
  log "Remaining (should be empty):"
  wr d1 list 2>/dev/null | grep -E "nextseason-dev" || echo "  no D1"
  wr queues list 2>/dev/null | grep -E "nextseason-dev" || echo "  no queues"
}
if [[ "${1:-}" == "--cleanup-only" ]]; then cleanup; exit 0; fi

record() { # key json
  node -e 'const fs=require("fs");const f=process.argv[1];const o=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};
    o[process.argv[2]]=JSON.parse(process.argv[3]);fs.writeFileSync(f,JSON.stringify(o,null,2));' "$results" "$1" "$2"
  echo "  $1: $2" | head -c 600; echo
}
jget() { node -e 'let v=JSON.parse(process.argv[1]);for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(typeof v==="object"?JSON.stringify(v):String(v??""))' "$1" "$2"; }

wr whoami | grep -iE "account|logged" | head -3
if wr d1 list 2>/dev/null | grep -q "$main"; then echo "Resources from an earlier run exist; run --cleanup-only first." >&2; exit 1; fi
rm -f "$results"; trap cleanup EXIT
failures=0
fail() { failures=$((failures + 1)); echo "  FAIL: $*"; }

log "1. Create throwaway resources"
main_id=$(wr d1 create "$main" 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
journal_id=$(wr d1 create "$journal" 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
[[ -n "$main_id" && -n "$journal_id" ]] || { echo "D1 create failed" >&2; exit 1; }
wr queues create "$q" | tail -1; wr queues create "$dlq" | tail -1
cat > "$cfg" <<JSON
{
  "name": "nextseason-dev",
  "main": "worker.ts",
  "compatibility_date": "2026-12-19",
  "compatibility_flags": ["fetch_redirect_error"],
  "workers_dev": true,
  "preview_urls": false,
  "observability": { "enabled": true, "traces": { "enabled": true } },
  "vars": { "BACKEND": "dev" },
  "triggers": { "crons": ["* * * * *", "*/5 * * * *", "17 3 * * *"] },
  "d1_databases": [
    { "binding": "DB", "database_name": "$main", "database_id": "$main_id", "migrations_dir": "../migrations/main" },
    { "binding": "JOURNAL", "database_name": "$journal", "database_id": "$journal_id", "migrations_dir": "../migrations/journal" }
  ],
  "queues": {
    "producers": [{ "binding": "DISPATCH", "queue": "$q" }],
    "consumers": [
      { "queue": "$q", "max_batch_size": 10, "max_batch_timeout": 5, "max_retries": 1, "retry_delay": 60, "dead_letter_queue": "$dlq" },
      { "queue": "$dlq", "max_batch_size": 10, "max_batch_timeout": 5, "max_retries": 10, "retry_delay": 60 }
    ]
  }
}
JSON
wr d1 migrations apply "$main" --remote -c "$cfg" | tail -2
wr d1 migrations apply "$journal" --remote -c "$cfg" | tail -2
url=$(wr deploy -c "$cfg" 2>&1 | tee /dev/stderr | grep -oE 'https://nextseason-dev\.[a-z0-9.-]+\.workers\.dev' | head -1)
[[ -n "$url" ]] || { echo "deploy failed or no workers.dev URL" >&2; exit 1; }
token=$(openssl rand -hex 32)
printf '%s' "$token" | wr secret put VALIDATION_TOKEN -c "$cfg" | tail -1
sleep 20
api() { curl -sS --max-time "${3:-60}" -X "${2:-GET}" -H "authorization: Bearer $token" "$url/__validate/$1"; }
wait_for() { # description timeout_s js-predicate-on-status
  local deadline=$(( $(date +%s) + $2 )) s
  while (( $(date +%s) < deadline )); do
    s=$(api status); if node -e "const s=JSON.parse(process.argv[1]); process.exit(($3)?0:1)" "$s" 2>/dev/null; then echo "  ok: $1"; return 0; fi
    sleep 20
  done
  echo "  TIMEOUT: $1"; echo "$s" | head -c 2000; echo; return 1
}
count() { echo "s.outbox.filter(r=>r.kind==='$1'&&r.state==='$2').reduce((a,r)=>a+r.n,0)"; }

log "2. D1 semantics the code relies on (L10, P1-R8)"
record d1_semantics "$(api d1 POST)"

log "3. Real Queues: delivery, transient failure to DLQ, sweeper recovery (P1-8, P1-10)"
record seed "$(api 'seed?ok=5&fail=2' POST)"
record lost "$(api lose POST)"
wait_for "5 ok rows done" 600 "$(count validation_ok done) >= 5" && r=pass || r=fail; record queue_delivery "\"$r\""
wait_for "2 failing rows dead via the DLQ" 900 "$(count validation_fail dead) === 2 && s.alerts.some(a=>a.key==='outbox_dead:validation_fail'&&a.severity==='critical')" && r=pass || r=fail; record dlq_dead "\"$r\""
wait_for "lost row recovered by the sweeper" 900 "$(count validation_ok done) >= 6" && r=pass || r=fail; record sweeper_recovery "\"$r\""

log "4. Restore drill through the runbook (criteria a and b, P1-R1, R3, R4, R4c)"
export WRANGLER_CONFIG=validation/wrangler.validation.jsonc
v1=$(jget "$(api token POST)" version); e1=$(jget "$(api event POST)" seq)
op1=$(jget "$(api secop POST)" op_id)
[[ -n "$op1" ]] || { echo "journaled op failed" >&2; exit 1; }
# Two restore scenarios at step 2. (1) The owner's usual path: a bookmark
# looked up from the requested time. Wherever it lands, recovery must hold:
# the runbook prints where the data ends and step 4 lists op1 for replay.
# (2) Step 2r to a bookmark captured right after v1/e1/op1, checked for an
# exact match. Observed Cloudflare behavior is recorded, never relied on.
bookmark=$(jget "$(wr d1 time-travel info "$main" --json -c "$cfg" 2>/dev/null)" bookmark)
[[ -n "$bookmark" ]] || { echo "no bookmark" >&2; exit 1; }
sleep 5; restore_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ); sleep 5
v2=$(jget "$(api token POST)" version); v3=$(jget "$(api token POST)" version)
e2=$(jget "$(api event POST)" seq); e3=$(jget "$(api event POST)" seq)
record before_restore "{\"restore_ts\":\"$restore_ts\",\"v1\":\"$v1\",\"v2\":\"$v2\",\"v3\":\"$v3\",\"seq\":[$e1,$e2,$e3]}"
# Writers that start before maintenance: A writes mid-drain, B after the restore.
api 'inflight?wait=120&name=A' POST 1200 > validation/.inflight-A & pa=$!
api 'inflight?wait=900&name=B' POST 1200 > validation/.inflight-B & pb=$!
sleep 5
rid=$(node -e 'console.log(crypto.randomUUID())')
scripts/restore/runbook.sh dev 1 "$rid" || { echo "step 1 failed" >&2; exit 1; }
# Writer C opens mid-drain (after the step 1 fence bump) and writes after the
# restore, well inside its 10-minute deadline: only the fence can stop it.
( sleep 420; api 'inflight?wait=570&name=C' POST 1200 > validation/.inflight-C ) & pc=$!
if scripts/restore/runbook.sh dev 2 "$rid" 00000000-00000000-00000000-00000000000000000000000000000000 >/dev/null 2>&1; then
  record drain_enforced '"FAIL: step 2 ran before the drain"'; exit 1
else record drain_enforced '"pass"'; fi
log "Drain: waiting 11.5 minutes"; sleep 690
ts_bookmark=$(jget "$(wr d1 time-travel info "$main" --timestamp="$restore_ts" --json -c "$cfg" 2>/dev/null)" bookmark)
[[ -n "$ts_bookmark" ]] || { echo "no bookmark for $restore_ts" >&2; exit 1; }
step2_out=$(scripts/restore/runbook.sh dev 2 "$rid" "$ts_bookmark") || { echo "step 2 failed" >&2; exit 1; }
echo "$step2_out"
ts_token=$(q "SELECT token_version AS v FROM apns_tokens WHERE installation_id = 'validation-installation'" v)
ts_op1=$(q "SELECT COUNT(*) AS n FROM security_ops WHERE op_id = '$op1'" n)
listed=$(scripts/restore/runbook.sh dev 4 "$rid")
op1_listed=$([[ "$listed" == *"$op1"* ]] && echo true || echo false)
record timestamp_restore "{\"requested\":\"$restore_ts\",\"bookmark\":\"$ts_bookmark\",\"same_as_captured\":$([[ $bookmark == "$ts_bookmark" ]] && echo true || echo false),\"runbook_reported\":\"$(echo "$step2_out" | grep 'Latest write' | sed 's/.*: //')\",\"has_v1\":$([[ $ts_token == "$v1" ]] && echo true || echo false),\"has_v2_or_v3\":$([[ $ts_token == "$v2" || $ts_token == "$v3" ]] && echo true || echo false),\"op1_present\":$([[ $ts_op1 == 1 ]] && echo true || echo false),\"op1_listed_for_replay\":$op1_listed}"
[[ "$op1_listed" == true ]] || fail "step 4 doesn't list the journaled op for replay after a timestamp restore"
scripts/restore/runbook.sh dev 2r "$rid" "$bookmark" || { echo "step 2r failed" >&2; exit 1; }
[[ "$(q "SELECT COUNT(*) AS n FROM security_ops WHERE op_id = '$op1'" n)" == 1 ]] || fail "captured-bookmark restore is missing the journaled op"
step2_done_ms=$(node -e 'console.log(Date.now())')
wait "$pa"; wait "$pb"; wait "$pc"
record inflight_A_after_step1 "$(cat validation/.inflight-A)"
record inflight_B_after_restore "$(cat validation/.inflight-B)"
record inflight_C_fence_only "$(cat validation/.inflight-C)"
record step2_done_ms "$step2_done_ms"
rm -f validation/.inflight-A validation/.inflight-B validation/.inflight-C
[[ "$(jget "$(cat "$results")" inflight_A_after_step1.outcome)" == fenced ]] || fail "writer A wasn't fenced"
[[ "$(jget "$(cat "$results")" inflight_B_after_restore.outcome)" =~ ^(expired|fenced)$ ]] || fail "writer B committed after the restore"
[[ "$(jget "$(cat "$results")" inflight_C_fence_only.outcome)" == fenced ]] || fail "writer C wasn't fenced"
c_at=$(jget "$(cat "$results")" inflight_C_fence_only.written_at_ms)
[[ -n "$c_at" && "$c_at" -gt "$step2_done_ms" ]] || fail "writer C wrote before the restore finished, so the fence-only check is inconclusive"
scripts/restore/runbook.sh dev 3 "$rid"
scripts/restore/runbook.sh dev 4 "$rid"
scripts/restore/runbook.sh dev 4 "$rid" --replayed
scripts/restore/runbook.sh dev 5 "$rid"
scripts/restore/runbook.sh dev 6 "$rid"
scripts/restore/runbook.sh dev 7 "$rid"
unset WRANGLER_CONFIG
restored=$(jget "$(api token)" version); v4=$(jget "$(api token POST)" version); e4=$(jget "$(api event POST)" seq)
record after_restore "{\"restored_version\":\"$restored\",\"restored_equals_v1\":$([[ $restored == "$v1" ]] && echo true || echo false),\"v4\":\"$v4\",\"v4_reused\":$([[ $v4 == "$v1" || $v4 == "$v2" || $v4 == "$v3" ]] && echo true || echo false),\"new_seq\":$e4,\"autoincrement_rewound\":$([[ "$e4" -le "$e3" ]] && echo true || echo false)}"
[[ "$restored" == "$v1" ]] || fail "restored data doesn't match the captured bookmark $bookmark"
[[ "$v4" != "$v1" && "$v4" != "$v2" && "$v4" != "$v3" ]] || fail "token version reused"
wait_for "after step 7: maintenance off, no validation row left in flight" 900 "!s.journal.maintenanceMode && $(count validation_ok done) >= 6 && !s.outbox.some(r=>r.kind==='validation_ok'&&r.state!=='done')" && r=pass || r=fail; record post_runbook_outbox "\"$r\""
log "Waiting one maintenance cron for the canary"; sleep 330
record post_restore_status "$(api status)"

for key in queue_delivery dlq_dead sweeper_recovery post_runbook_outbox; do
  [[ "$(jget "$(cat "$results")" "$key")" == pass ]] || fail "$key"
done
[[ "$(jget "$(cat "$results")" d1_semantics.pass)" == true ]] || fail "d1_semantics"
log "5. Done with $failures failure(s). Results in $results; cleanup runs now."
exit $(( failures > 0 ))
