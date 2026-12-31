#!/usr/bin/env bash
# Owner security operations (Phase 2 design §3.7). Writes one owner request to
# the REMOTE journal database; the Worker executes it atomically (journaled,
# replayed after a restore). Run only with the owner's approval.
#
# Usage: scripts/ops/security-op.sh <dev|beta|prod> <action> <args...> [--request-id <uuid>]
#   suspend|unsuspend|reset|rotation-required|purge <installation-id>
#   complimentary-approve|complimentary-reject|complimentary-revoke <claim-id>
#   slot-reassign <subscription|complimentary> <entitlement-id> <from-installation> <to-installation>
#   displacement-reset <subscription|complimentary> <entitlement-id>
#   config-set <key> <value>
#   status <request-id>          read-only
# Re-run with the same --request-id after a lost response: it is not applied twice.
set -euo pipefail

env_name=${1:?backend}; action=${2:?action}; shift 2
case "$env_name" in dev|beta|prod) ;; *) echo "unknown backend" >&2; exit 2 ;; esac
request_id=""
args=()
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --request-id ]]; then request_id=${2:?request id}; shift 2; else args+=("$1"); shift; fi
done
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.."
env_flag=(); [[ "$env_name" == dev ]] || env_flag=(--env "$env_name")
journal="nextseason-$env_name-journal"
wr() { npx wrangler "$@" ${env_flag[@]+"${env_flag[@]}"} ${WRANGLER_CONFIG:+--config "$WRANGLER_CONFIG"}; }
uuid_re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
need_uuid() { [[ "$1" =~ $uuid_re ]] || { echo "not a lowercase UUID: $1" >&2; exit 2; }; }
newid() { node -e 'process.stdout.write(crypto.randomUUID())'; }
d1() { wr d1 execute "$journal" --remote --json --command="$1"; }
show() { node -e 'const o = JSON.parse(process.argv[1]); console.log(JSON.stringify(o.at(-1)?.results?.[0] ?? null, null, 2))' "$1"; }

if [[ "$action" == status ]]; then
  need_uuid "${args[0]:-}"
  show "$(d1 "SELECT request_id, op_id, action, subject, state, attempts, result_json FROM owner_requests WHERE request_id = '${args[0]}'")"
  exit 0
fi

a=("${args[@]+"${args[@]}"}")
args_json='{}'
case "$action" in
  suspend|unsuspend|reset|rotation-required|purge)
    need_uuid "${a[0]:-}"; subject="inst:${a[0]}"
    case "$action" in
      suspend) op=suspended ;; unsuspend) op=unsuspended ;; reset) op=reset ;;
      rotation-required) op=rotation_required ;; purge) op=purged ;;
    esac ;;
  complimentary-approve|complimentary-reject|complimentary-revoke)
    need_uuid "${a[0]:-}"; subject="claim:${a[0]}"
    case "$action" in
      complimentary-approve) op=complimentary_approved ;; complimentary-reject) op=complimentary_rejected ;;
      complimentary-revoke) op=complimentary_revoked ;;
    esac ;;
  slot-reassign|displacement-reset)
    kind=${a[0]:-}; ent=${a[1]:-}
    [[ "$kind" == subscription || "$kind" == complimentary ]] || { echo "kind must be subscription or complimentary" >&2; exit 2; }
    [[ "$ent" =~ ^[A-Za-z0-9-]{1,64}$ ]] || { echo "bad entitlement id" >&2; exit 2; }
    subject="ent:$kind:$ent"
    if [[ "$action" == slot-reassign ]]; then
      need_uuid "${a[2]:-}"; need_uuid "${a[3]:-}"; op=slot_reassigned
      args_json="{\"fromInstallation\":\"${a[2]}\",\"toInstallation\":\"${a[3]}\"}"
    else
      op=displacement_reset
    fi ;;
  config-set)
    key=${a[0]:-}; value=${a[1]:-}
    [[ "$key" =~ ^[a-z_]{1,40}$ ]] || { echo "bad key" >&2; exit 2; }
    [[ "$value" =~ ^[A-Za-z0-9._-]{1,40}$ ]] || { echo "bad value" >&2; exit 2; }
    subject="config:$key"; op=config_set; args_json="{\"value\":\"$value\"}" ;;
  *) echo "unknown action" >&2; exit 2 ;;
esac

[[ -n "$request_id" ]] || request_id=$(newid)
need_uuid "$request_id"
sql=$(cat "$here/sql/owner-request.sql")
for pair in "request_id=$request_id" "op_id=$(newid)" "action=$op" "subject=$subject" "args_json=$args_json"; do
  sql=${sql//\{\{${pair%%=*}\}\}/${pair#*=}}
done
out=$(d1 "$sql")
state=$(node -e 'const o = JSON.parse(process.argv[1]); process.stdout.write(String(o.at(-1)?.results?.[0]?.state ?? ""))' "$out")
[[ -n "$state" ]] || { echo "Refused: maintenance is on or a restore runbook is open." >&2; exit 1; }
echo "Request $request_id ($op on $subject) is $state. The Worker runs requests every minute; waiting..."
for _ in $(seq 1 30); do
  out=$(d1 "SELECT request_id, op_id, state, result_json FROM owner_requests WHERE request_id = '$request_id'")
  state=$(node -e 'const o = JSON.parse(process.argv[1]); process.stdout.write(String(o.at(-1)?.results?.[0]?.state ?? ""))' "$out")
  case "$state" in done|refused|failed) show "$out"; [[ "$state" == done ]]; exit $? ;; esac
  sleep 10
done
echo "Still $state after 5 minutes. Check later with: $0 $env_name status $request_id"
