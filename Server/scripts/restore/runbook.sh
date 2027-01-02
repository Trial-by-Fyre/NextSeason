#!/usr/bin/env bash
# Main-database restore runbook (Phase 1 design §2.6, spec §2.8). This is the
# ONLY supported way to restore the main database (F1).
# Owner-run only. Every step writes to REMOTE resources: run it only as part of
# an approved restore. Each step first checks, read-only, that the journal is
# at the previous step for this restore ID; its SQL is gated on the step too.
# Repeating a completed step changes nothing.
#
# Usage: scripts/restore/runbook.sh <dev|beta|prod> <step> <restore-id> [args]
#   1                          maintenance on, fences, pause queues, start the drain clock
#   2 <bookmark>               after the 11-min drain and resolver: Time Travel restore
#   2 --timestamp <iso>        the same, with the bookmark looked up for a timestamp
#                              (it can land minutes earlier: check the printed result)
#   2 <bookmark> --already-restored
#                              restore happened outside the runbook (canary alert):
#                              record it, mark pending journal rows uncertain
#   3                          re-apply main migrations if the restored schema is older
#   4                          ask the Worker's runbook-window job to replay (#25 §4.3) and
#                              list the candidates: committed rows last applied within 31
#                              days and every unreviewed uncertain row
#   4 --status                 show the replay report and state (read-only)
#   4 --replayed               confirm the replay is done; refused until the job reports done
#   5                          new epoch, fence and epoch mirror (also the abort path from 1);
#                              after a restore also: subscription refresh, no-downgrade
#                              window, re-projection, and a config check against the journal
#   6                          quota from checkpoints; reset restore-detection marks. After a
#                              restore, MotN stays off until the owner confirms its usage
#                              with scripts/ops/motn-handover.sh restored
#   7                          requeue in-flight outbox rows, resume queues, maintenance off
#   review <op-id> <applied|not_applied>
#                              record the owner's review of an 'uncertain' journal row
#                              (any time; starts its 90-day retention). 'applied' also
#                              submits the action as an owner request, which the Worker
#                              refuses if a later operation on the subject exists (F10)
#
# The provider Worker (wrangler.provider.jsonc, #26) needs no step of its own: it
# reads the maintenance flag before every run, and step 1's fence stops a run
# already in progress. The push Worker (wrangler.push.jsonc, #27) works the same way,
# and step 7 tells it when the restore was. All Workers must be on the same version
# after a restore.
set -euo pipefail

env_name=${1:?backend}; step=${2:?step}; restore_id=${3:?restore id}
case "$env_name" in dev|beta|prod) ;; *) echo "unknown backend" >&2; exit 2 ;; esac
[[ "$restore_id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
  { echo "restore id must be a lowercase UUID" >&2; exit 2; }

here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.."
env_flag=(); [[ "$env_name" == dev ]] || env_flag=(--env "$env_name")
main="nextseason-$env_name-main"; journal="nextseason-$env_name-journal"
queue="nextseason-$env_name-dispatch"
# ${arr[@]+...} keeps macOS bash 3.2 happy with an empty array under set -u (L1).
# WRANGLER_CONFIG (optional, no spaces) selects another config file; the
# hosted validation uses it for its throwaway resources.
wr() { npx wrangler "$@" ${env_flag[@]+"${env_flag[@]}"} ${WRANGLER_CONFIG:+--config "$WRANGLER_CONFIG"}; }
rand() { openssl rand -hex 16; }

render() { # file key=value...
  local sql; sql=$(cat "$here/sql/$1"); shift
  for pair in "$@"; do sql=${sql//\{\{${pair%%=*}\}\}/${pair#*=}}; done
  printf '%s' "$sql"
}
d1() { # database sql
  # --command=... : SQL starting with "--" (a comment) must not parse as a flag.
  wr d1 execute "$1" --remote --json --command="$2"
}
# Last statement's first row, field $2, from wrangler's --json output.
field() {
  node -e 'const o = JSON.parse(process.argv[1]); const r = o[o.length - 1]?.results?.[0] ?? {};
    const v = r[process.argv[2]]; process.stdout.write(v === undefined || v === null ? "" : String(v));' "$1" "$2"
}
refuse() { echo "Refused: $1" >&2; [[ -n "${2:-}" ]] && echo "$2" >&2; exit 1; }
expect_step() { # json expected
  [[ "$(field "$1" runbook_step)" == "$2" ]] || refuse "runbook is not at step $2." "$1"
}
# Read-only check before any write (M4): the journal is at one of the given
# steps for this restore ID.
require_step() { # allowed-steps...
  local out at id; out=$(d1 "$journal" "$(cat "$here/sql/check-step.sql")")
  at=$(field "$out" runbook_step); id=$(field "$out" runbook_restore_id)
  [[ "$id" == "$restore_id" ]] || refuse "the open runbook is '${id:-none}', not $restore_id."
  for s in "$@"; do [[ "$at" == "$s" ]] && return 0; done
  refuse "runbook is at step $at; step $step needs step ${*// / or }."
}

case "$step" in
  1)
    out=$(d1 "$journal" "$(render step1-journal.sql journal_fence="$(rand)" restore_id="$restore_id")")
    expect_step "$out" 1
    [[ "$(field "$out" runbook_restore_id)" == "$restore_id" ]] || refuse "another runbook is open."
    wr queues pause-delivery "$queue"; wr queues pause-delivery "$queue-dlq"
    d1 "$main" "$(render step1-main.sql fence="$(rand)")" >/dev/null
    out=$(d1 "$journal" "$(render step1b-journal.sql restore_id="$restore_id")"); expect_step "$out" 1
    echo "Maintenance on. Step 2 is refused until 11 minutes from now and until no journal row is pending."
    ;;
  2)
    if [[ "${4:-}" == "--timestamp" ]]; then
      ts=${5:?timestamp}
      [[ "$ts" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]] || { echo "timestamp must be ISO 8601 UTC, e.g. 2026-12-20T10:15:00Z" >&2; exit 2; }
      require_step 1
      info=$(wr d1 time-travel info "$main" --timestamp="$ts" --json)
      bookmark=$(node -e 'const o = JSON.parse(process.argv[1]); process.stdout.write(String(o.bookmark ?? ""))' "$info")
      echo "Bookmark for $ts: $bookmark"
      set -- "$1" "$2" "$3" "$bookmark"
    fi
    bookmark=${4:?bookmark}
    [[ "$bookmark" =~ ^[0-9a-f-]{16,128}$ ]] || { echo "bookmark looks wrong" >&2; exit 2; } # L2
    require_step 1
    if [[ "${5:-}" == "--already-restored" ]]; then
      out=$(d1 "$journal" "$(render step2-already-restored-journal.sql bookmark="$bookmark" restore_id="$restore_id")")
      expect_step "$out" 2
      echo "Recorded. Pending journal rows are now 'uncertain'; review them at step 4."
    else
      out=$(d1 "$journal" "$(render step2-journal.sql bookmark="$bookmark" restore_id="$restore_id")")
      expect_step "$out" 2 # refused before the drain or while rows are pending
      wr d1 time-travel restore "$main" --bookmark="$bookmark" ||
        refuse "the Time Travel call failed. Retry it with: $0 $env_name 2r $restore_id $bookmark"
    fi
    # A timestamp's bookmark can land earlier than the timestamp (hosted drill,
    # Dec 19). Show where the restored data actually ends.
    out=$(d1 "$main" "$(cat "$here/sql/restored-point.sql")")
    echo "Latest write in the restored main DB: $(node -e 'const v=Number(process.argv[1]); console.log(v ? new Date(v).toISOString() : "none")' "$(field "$out" latest_ms)")"
    echo "If that isn't where you meant to restore to, pick another bookmark (wrangler d1 time-travel info) and run step 2r."
    ;;
  2r) # restore again while still at step 2: retry a failed Time Travel call,
      # or choose another bookmark if the restored data doesn't end where
      # intended. No assumption is made about how far a timestamp's bookmark
      # can be from the timestamp: the owner checks the printed result.
    bookmark=${4:?bookmark}
    [[ "$bookmark" =~ ^[0-9a-f-]{16,128}$ ]] || { echo "bookmark looks wrong" >&2; exit 2; }
    require_step 2
    d1 "$journal" "UPDATE flags SET runbook_bookmark = '$bookmark' WHERE id = 1 AND runbook_step = 2 AND runbook_restore_id = '$restore_id'" >/dev/null
    wr d1 time-travel restore "$main" --bookmark="$bookmark" || refuse "the Time Travel call failed; retry step 2r."
    out=$(d1 "$main" "$(cat "$here/sql/restored-point.sql")")
    echo "Latest write in the restored main DB: $(node -e 'const v=Number(process.argv[1]); console.log(v ? new Date(v).toISOString() : "none")' "$(field "$out" latest_ms)")"
    ;;
  3)
    require_step 2
    wr d1 migrations apply "$main" --remote
    out=$(d1 "$journal" "$(render step3-journal.sql restore_id="$restore_id")"); expect_step "$out" 3
    ;;
  4)
    require_step 3
    case "${4:-}" in
      "")
        out=$(d1 "$journal" "$(render step4-request-replay.sql restore_id="$restore_id")")
        [[ "$(field "$out" replay_restore_id)" == "$restore_id" ]] || refuse "could not request the replay." "$out"
        d1 "$journal" "$(cat "$here/sql/step4-list-replay.sql")"
        echo "Replay requested ($(field "$out" replay_state)). The Worker's maintenance job replays the rows above"
        echo "in seq order, a batch per minute. Watch it with: $0 $env_name 4 $restore_id --status"
        echo "Then confirm with: $0 $env_name 4 $restore_id --replayed"
        ;;
      --status)
        d1 "$journal" "$(render step4-replay-report.sql restore_id="$restore_id")"
        ;;
      --replayed)
        out=$(d1 "$journal" "$(render step4-replay-report.sql restore_id="$restore_id")")
        [[ "$(field "$out" replay_state)" == done ]] || refuse "the replay job has not finished (state: $(field "$out" replay_state))."
        echo "Rows not applied because they were uncertain and loosen access: $(field "$out" not_applied) (review them later)."
        out=$(d1 "$journal" "$(render step4-journal.sql restore_id="$restore_id")"); expect_step "$out" 4
        ;;
      *) echo "unknown step 4 option" >&2; exit 2 ;;
    esac
    ;;
  5)
    require_step 1 4 5
    out=$(d1 "$journal" "$(render step5-journal.sql restore_id="$restore_id")"); expect_step "$out" 5
    epoch=$(field "$out" event_epoch); [[ "$epoch" =~ ^[0-9]+$ ]] || refuse "bad epoch" "$out" # L2
    d1 "$main" "$(render step5-main.sql fence="$(rand)" epoch="$epoch")" >/dev/null
    if [[ -n "$(field "$out" runbook_bookmark)" ]]; then # a restore happened (not the abort path)
      d1 "$main" "$(cat "$here/sql/step5-identity.sql")" >/dev/null
      # Final check: every config key equals its latest journaled config-set.
      expected=$(d1 "$journal" "$(cat "$here/sql/step5-config-journal.sql")")
      actual=$(d1 "$main" "SELECT key, value FROM config")
      node "$here/config-diff.mjs" "$expected" "$actual"
    fi
    ;;
  6)
    require_step 5
    cps=$(d1 "$journal" "SELECT provider, period_key, used_high_water, provisional_high_water, hard_limit, planning_limit, provisional_limit, correction_epoch, provider_used_seen FROM quota_checkpoints")
    checkpoints=$(node "$here/checkpoints.mjs" "$cps")
    [[ -n "$checkpoints" ]] || refuse "could not build the checkpoint query" "$cps"
    # Skipped only on the abort path, where nothing was restored.
    out=$(d1 "$journal" "$(cat "$here/sql/check-step.sql")")
    if [[ -n "$(field "$out" runbook_bookmark)" ]]; then
      out=$(d1 "$main" "$(render step6-motn.sql)"); waits=$(field "$out" motn_waits)
      [[ "$waits" =~ ^[01]$ ]] || refuse "could not hold MotN" "$out"
      if [[ "$waits" == 1 ]]; then
        echo "MotN stays off. After step 7, check its dashboard, then run:"
        echo "  scripts/ops/motn-handover.sh restored $env_name <used on the dashboard>"
      fi
    fi
    out=$(d1 "$main" "$(render step6-main.sql checkpoints="$checkpoints")")
    seq=$(field "$out" events_seq)
    canary=$(node -e 'const o = JSON.parse(process.argv[1]); process.stdout.write(String(o[o.length - 2]?.results?.[0]?.canary ?? ""))' "$out")
    [[ "$canary" =~ ^[0-9]+$ && "$seq" =~ ^[0-9]+$ ]] || refuse "unexpected step 6 output" "$out" # L2
    out=$(d1 "$journal" "$(render step6-journal.sql canary="$canary" events_seq="$seq" restore_id="$restore_id")")
    expect_step "$out" 6
    ;;
  7)
    require_step 6
    out=$(d1 "$journal" "$(cat "$here/sql/check-step.sql")")
    if [[ -n "$(field "$out" runbook_bookmark)" ]]; then # not on the abort path
      d1 "$main" "$(cat "$here/sql/step7-push.sql")" >/dev/null
    fi
    d1 "$main" "$(render step7-main.sql)" >/dev/null
    wr queues resume-delivery "$queue"; wr queues resume-delivery "$queue-dlq"
    out=$(d1 "$journal" "$(render step7-journal.sql restore_id="$restore_id")"); expect_step "$out" 0
    echo "Maintenance off."
    ;;
  review)
    op_id=${4:?op id}; resolution=${5:?applied or not_applied}
    [[ "$op_id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "bad op id" >&2; exit 2; }
    case "$resolution" in applied|not_applied) ;; *) echo "resolution must be applied or not_applied" >&2; exit 2 ;; esac
    d1 "$journal" "$(render review-uncertain.sql op_id="$op_id" resolution="$resolution")"
    if [[ "$resolution" == applied ]]; then
      request_id=${6:-$(node -e 'process.stdout.write(crypto.randomUUID())')}
      d1 "$journal" "$(render review-applied-request.sql op_id="$op_id" request_id="$request_id" new_op_id="$(node -e 'process.stdout.write(crypto.randomUUID())')")"
      echo "Submitted as owner request $request_id. Check it with: scripts/ops/security-op.sh $env_name status $request_id"
    fi
    ;;
  *) echo "unknown step" >&2; exit 2 ;;
esac
