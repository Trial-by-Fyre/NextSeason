#!/usr/bin/env bash
# Device and Sandbox validation backends for #25 (plan: two-part device
# session). Owner-run, with the owner's approval: it CREATES two throwaway
# backends, `dev` (Xcode debug build with the local .storekit file) and `beta`
# (internal TestFlight build, real Sandbox), each with its own Worker, D1 pair
# and queues, all named nextseason-<dev|beta>-*-val. --cleanup DELETES them.
#
# Usage (from Server/, wrangler logged in):
#   validation/device-session.sh up            create, migrate, deploy, enable registration, print URLs
#   validation/device-session.sh apple-key <issuer-id> <key-id> <path-to.p8> <app-apple-id>
#                                              store the In-App Purchase key on `beta` (secrets; the
#                                              .p8 is read from disk and never printed)
#   validation/device-session.sh status        redacted server-side summary of both backends
#   validation/device-session.sh notify-off    beta: change the notification path, so Apple's next
#                                              deliveries get 404 and are missed (history-recovery test)
#   validation/device-session.sh notify-on     beta: restore the path in App Store Connect's URL
#   validation/device-session.sh lookup-now    beta: mark every subscription for a Server API status lookup
#                                              (the 5-minute status job runs it); space repeated lookups 5+ minutes apart
#   validation/device-session.sh history-now   beta: open a history-recovery window for the last 6 hours
#                                              (normally the daily run opens it); the 5-minute cron runs it
#   validation/device-session.sh cleanup       delete every resource this script created
# State (URLs and IDs, no secrets): validation/.device-session.json (not committed).
set -uo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false CI=1
state=validation/.device-session.json
wr() { npx wrangler "$@"; }
log() { printf '\n[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
jget() { node -e 'let v=JSON.parse(process.argv[1]);for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(typeof v==="object"?JSON.stringify(v):String(v??""))' "$1" "$2"; }
sget() { [[ -f "$state" ]] && jget "$(cat "$state")" "$1"; }
sset() { node -e 'const fs=require("fs");const f=process.argv[1];const o=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};
  o[process.argv[2]]=process.argv[3];fs.writeFileSync(f,JSON.stringify(o,null,2));' "$state" "$1" "$2"; }
cfg() { echo "validation/wrangler.device-$1.jsonc"; }
names() { # backend -> worker main journal queue dlq
  echo "nextseason-$1-val nextseason-$1-main-val nextseason-$1-journal-val nextseason-$1-dispatch-val nextseason-$1-dlq-val"
}
sql() { # backend db sql -> json
  wr d1 execute "$2" --remote --json -c "$(cfg "$1")" --command="$3" 2>/dev/null
}

config_set() { # backend key value: journaled owner request, run by the Worker's minute cron
  local b=$1 worker main journal q dlq sql rid state
  read -r worker main journal q dlq <<<"$(names "$b")"
  rid=$(node -e 'process.stdout.write(crypto.randomUUID())')
  sql=$(cat scripts/ops/sql/owner-request.sql)
  for pair in "request_id=$rid" "op_id=$(node -e 'process.stdout.write(crypto.randomUUID())')" \
    "action=config_set" "subject=config:$2" "args_json={\"value\":\"$3\"}"; do
    sql=${sql//\{\{${pair%%=*}\}\}/${pair#*=}}
  done
  sql "$b" "$journal" "$sql" >/dev/null
  for _ in $(seq 1 48); do
    sleep 10
    state=$(jget "$(sql "$b" "$journal" "SELECT state FROM owner_requests WHERE request_id = '$rid'")" "0.results.0.state")
    case "$state" in done) log "[$b] $2 = $3"; return 0 ;; refused|failed) echo "[$b] config $2: $state" >&2; return 1 ;; esac
  done
  echo "[$b] config $2 still pending after 8 minutes" >&2; return 1
}

up_backend() {
  local b=$1 worker main journal q dlq mid jid url ns
  read -r worker main journal q dlq <<<"$(names "$b")"
  if wr d1 list 2>/dev/null | grep -q "$main"; then echo "$main exists; run cleanup first." >&2; return 1; fi
  log "[$b] create resources"
  mid=$(wr d1 create "$main" 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  jid=$(wr d1 create "$journal" 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  [[ -n "$mid" && -n "$jid" ]] || { echo "D1 create failed" >&2; return 1; }
  wr queues create "$q" | tail -1; wr queues create "$dlq" | tail -1
  [[ $b == dev ]] && ns=2598 || ns=2597
  cat > "$(cfg "$b")" <<JSON
{
  "name": "$worker",
  "main": "../src/index.ts",
  "compatibility_date": "2026-12-19",
  "compatibility_flags": ["fetch_redirect_error", "nodejs_compat"],
  "limits": { "cpu_ms": 300 },
  "workers_dev": true,
  "preview_urls": false,
  "observability": { "enabled": true },
  "vars": { "BACKEND": "$b", "BUNDLE_ID": "com.TrialByFyre.NextSeason", "TEAM_ID": "JTVUXCB28U" },
  "ratelimits": [{ "name": "IP_LIMITER", "namespace_id": "$ns", "simple": { "limit": 60, "period": 60 } }],
  "triggers": { "crons": ["* * * * *", "*/5 * * * *", "17 3 * * *"] },
  "d1_databases": [
    { "binding": "DB", "database_name": "$main", "database_id": "$mid", "migrations_dir": "../migrations/main" },
    { "binding": "JOURNAL", "database_name": "$journal", "database_id": "$jid", "migrations_dir": "../migrations/journal" }
  ],
  "queues": {
    "producers": [{ "binding": "DISPATCH", "queue": "$q" }],
    "consumers": [
      { "queue": "$q", "max_batch_size": 10, "max_batch_timeout": 5, "max_retries": 5, "retry_delay": 60, "dead_letter_queue": "$dlq" },
      { "queue": "$dlq", "max_batch_size": 10, "max_batch_timeout": 5, "max_retries": 10, "retry_delay": 300 }
    ]
  }
}
JSON
  wr d1 migrations apply "$main" --remote -c "$(cfg "$b")" | tail -1
  wr d1 migrations apply "$journal" --remote -c "$(cfg "$b")" | tail -1
  url=$(wr deploy -c "$(cfg "$b")" 2>&1 | grep -oE "https://$worker\.[a-z0-9.-]+\.workers\.dev" | head -1)
  [[ -n "$url" ]] || { echo "deploy failed" >&2; return 1; }
  sset "${b}_url" "$url"
  if [[ $b == beta ]]; then
    local secret; secret=$(openssl rand -hex 16)
    printf '%s' "$secret" | wr secret put NOTIFICATION_PATH -c "$(cfg "$b")" | tail -1
    # The notification URL is configuration for App Store Connect, not a
    # credential, but keep it out of logs: it's printed once, here.
    sset beta_notification_url "$url/v1/appstore/notifications/$secret"
    sset beta_notification_secret "$secret"
  fi
  config_set "$b" registration_enabled 1 || return 1
  # On, so the refusal checks prove the client itself never falls back to provisional.
  config_set "$b" provisional_enabled 1 || return 1
  log "[$b] ready: $url"
}

case "${1:-}" in
  up)
    up_backend dev && up_backend beta || exit 1
    log "Info.plist values for the validation build only:"
    echo "  V2BackendURLdev  = $(sget dev_url)"
    echo "  V2BackendURLbeta = $(sget beta_url)"
    echo "Sandbox Server Notifications URL (V2), for the test window only (record your current one first):"
    echo "  $(sget beta_notification_url)"
    ;;
  apple-key)
    issuer=${2:?issuer id}; key_id=${3:?key id}; p8=${4:?path to .p8}; app_id=${5:?numeric app Apple ID}
    [[ -f "$p8" ]] || { echo "no such file: $p8" >&2; exit 2; }
    [[ "$app_id" =~ ^[0-9]+$ ]] || { echo "app Apple ID must be numeric" >&2; exit 2; }
    printf '%s' "$issuer" | wr secret put APPLE_API_ISSUER_ID -c "$(cfg beta)" | tail -1
    printf '%s' "$key_id" | wr secret put APPLE_API_KEY_ID -c "$(cfg beta)" | tail -1
    wr secret put APPLE_API_PRIVATE_KEY -c "$(cfg beta)" < "$p8" | tail -1
    printf '%s' "$app_id" | wr secret put APP_APPLE_ID -c "$(cfg beta)" | tail -1
    log "beta: In-App Purchase key stored as secrets"
    ;;
  notify-off)
    openssl rand -hex 16 | tr -d '\n' | wr secret put NOTIFICATION_PATH -c "$(cfg beta)" | tail -1
    log "beta: notifications now miss (404) until notify-on"
    ;;
  notify-on)
    printf '%s' "$(sget beta_notification_secret)" | wr secret put NOTIFICATION_PATH -c "$(cfg beta)" | tail -1
    log "beta: notification path restored; history recovery (every 5 min) fetches what was missed"
    ;;
  lookup-now)
    read -r worker main journal q dlq <<<"$(names beta)"
    sql beta "$main" "UPDATE apple_lookups SET refresh_required = 1, fetched_at = 0" >/dev/null
    log "beta: lookups due; run status after the next 5-minute run"
    ;;
  history-now)
    read -r worker main journal q dlq <<<"$(names beta)"
    sql beta "$main" "INSERT INTO checkpoints (name, value_json, updated_at)
      SELECT 'history_recovery', json_object('startDate', CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) - 21600000,
        'endDate', CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER), 'token', NULL, 'pages', 0),
        CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
      ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at" >/dev/null
    log "beta: history window opened; the next 5-minute cron fetches it"
    ;;
  status)
    for b in dev beta; do
      read -r worker main journal q dlq <<<"$(names "$b")"
      [[ -f "$(cfg "$b")" ]] || { echo "[$b] not up"; continue; }
      echo "=== $b ($(sget "${b}_url"))"
      for query in \
        "SELECT substr(id,1,8) AS id, status, class, attestation_state, environment, effective_plan, plan_reason, evidence_revision, credential_generation, CASE WHEN app_transaction_id IS NULL THEN 0 ELSE 1 END AS has_account, datetime(last_contact_at/1000,'unixepoch') AS last_contact FROM installations ORDER BY created_at" \
        "SELECT entitlement_kind AS kind, substr(entitlement_id,1,6) AS ent, substr(installation_id,1,8) AS inst, state FROM entitlement_links UNION ALL SELECT entitlement_kind, substr(entitlement_id,1,6), substr(installation_id,1,8), 'pending' FROM pending_links" \
        "SELECT substr(original_transaction_id,1,6) AS sub, status, status_source, datetime(status_expires_date/1000,'unixepoch') AS confirmed_expiry, datetime(status_grace_expires_date/1000,'unixepoch') AS grace, confirmed_inactive_at IS NOT NULL AS inactive, strftime('%Y-%m-%d %H:%M:%f', status_order_key/1000.0, 'unixepoch') AS order_key FROM sub_status" \
        "SELECT substr(transaction_id,1,6) AS tx, substr(original_transaction_id,1,6) AS sub, environment, datetime(purchase_date/1000,'unixepoch') AS purchased, datetime(expires_date/1000,'unixepoch') AS expires, revocation_date IS NOT NULL AS revoked, app_transaction_id IS NOT NULL AS bound FROM sub_transactions ORDER BY purchase_date" \
        "SELECT type, datetime(received_at/1000,'unixepoch') AS at FROM appstore_notifications ORDER BY received_at" \
        "SELECT substr(original_transaction_id,1,6) AS sub, strftime('%Y-%m-%d %H:%M:%f', fetched_at/1000.0, 'unixepoch') AS fetched, refresh_required, last_error_code FROM apple_lookups" \
        "SELECT substr(installation_id,1,8) AS inst, COUNT(*) AS shows, SUM(effective_monitoring) AS monitored FROM watchlist_associations GROUP BY installation_id" \
        "SELECT substr(installation_id,1,8) AS inst, authorization_status, disabled_version IS NOT NULL AND disabled_version = token_version AS disabled FROM apns_tokens"; do
        node -e 'const o=JSON.parse(process.argv[1]); const r=o.at(-1)?.results??[]; console.table(r.length?r:[{"(none)":""}])' "$(sql "$b" "$main" "$query" || echo '[]')"
      done
    done
    ;;
  cleanup)
    for b in dev beta; do
      read -r worker main journal q dlq <<<"$(names "$b")"
      log "[$b] delete"
      wr queues consumer remove "$q" "$worker" 2>&1 | tail -1
      wr queues consumer remove "$dlq" "$worker" 2>&1 | tail -1
      wr delete --name "$worker" --force 2>&1 | tail -1
      wr queues delete "$q" 2>&1 | tail -1; wr queues delete "$dlq" 2>&1 | tail -1
      wr d1 delete "$main" -y 2>&1 | tail -1; wr d1 delete "$journal" -y 2>&1 | tail -1
      rm -f "$(cfg "$b")"
    done
    rm -f "$state"
    log "Remaining (should be empty):"
    wr d1 list 2>/dev/null | grep -E -- "-val" || echo "  no D1"
    wr queues list 2>/dev/null | grep -E -- "-val" || echo "  no queues"
    ;;
  *) sed -n 2,16p "$0"; exit 2 ;;
esac
