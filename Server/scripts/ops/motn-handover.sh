#!/usr/bin/env bash
# Moves the one MotN account between backends (#26 §4.6). Only one backend may
# hold the key. Stops at the first failure. Changes hosted state: run only with
# the owner's approval.
#
# Usage:
#   scripts/ops/motn-handover.sh leave <backend>
#       Turns MotN off, waits for open calls, gives up the account, deletes the
#       key and prints the handover record. Then press "Reset API Key" on
#       MotN's dashboard.
#   scripts/ops/motn-handover.sh join <backend> <used> <record|no-record>
#       <used> is the dashboard's figure. Checks that the old key is refused,
#       takes over the counts, asks for the new key and turns MotN on.
#   scripts/ops/motn-handover.sh first <backend> <used>
#       The very first activation: there is no old key and no record.
#   scripts/ops/motn-handover.sh restored <backend> <used>
#       After a database restore, on the backend that has the account. First check
#       on the dashboard that the plan and the reset date are as before. The key
#       stays. Turns MotN on again.
# Keys are asked for without showing them. They are never saved or logged.
set -euo pipefail

step=${1:?leave, join, first or restored}; env_name=${2:?backend}
case "$step" in leave|join|first|restored) ;; *) echo "unknown step" >&2; exit 2 ;; esac
case "$env_name" in dev|beta|prod) ;; *) echo "unknown backend" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.."
env_flag=(); [[ "$env_name" == dev ]] || env_flag=(--env "$env_name")
main="nextseason-$env_name-main"
op() { "$here/security-op.sh" "$env_name" "$@"; }
field() {
  npx wrangler d1 execute "$main" --remote --json --command="$1" ${env_flag[@]+"${env_flag[@]}"} |
    node -e 'let t = ""; process.stdin.on("data", (d) => t += d).on("end", () => process.stdout.write(String(Object.values(JSON.parse(t).at(-1).results[0] ?? {})[0] ?? "")))'
}
secret() { npx wrangler secret "$1" MOTN_API_KEY --config wrangler.provider.jsonc ${env_flag[@]+"${env_flag[@]}"}; }
anchor=$(field "SELECT value FROM config WHERE key = 'motn_cycle_anchor_day'")
[[ "$anchor" =~ ^([1-9]|1[0-9]|2[0-8])$ ]] || { echo "could not read the billing day" >&2; exit 1; }
period=$(node -e '
  const day = Number(process.argv[1]), d = new Date();
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (d.getUTCDate() < day ? 1 : 0), 1));
  process.stdout.write(`${start.toISOString().slice(0, 7)}@${day}`);' "$anchor")

if [[ "$step" == leave ]]; then
  op config-set motn_enabled 0
  for i in $(seq 1 31); do
    open=$(field "SELECT COUNT(*) FROM quota_reservations WHERE provider = 'motn' AND state IN ('reserved','dispatched')")
    [[ "$open" == 0 ]] && break
    [[ "$i" == 31 ]] && { echo "A call is still open after 15 minutes. Nothing was handed over." >&2; exit 1; }
    sleep 30
  done
  op motn-deactivate
  record=$(field "SELECT period_key || ':' || used || ':' || provisional_used FROM quota_buckets WHERE provider = 'motn' AND period_key = '$period'")
  secret delete
  echo "Handover record: ${record:-$period:0:0}"
  echo "Now reset the API key on MotN's dashboard, then run: $0 join <new backend> <used on the dashboard> ${record:-$period:0:0}"
  exit 0
fi

used=${3:?used, from the dashboard}
if [[ "$step" == restored ]]; then
  op config-set motn_enabled 0
  op motn-activate "$period" "$used" restored
  op config-set motn_enabled 1
  echo "MotN is on again for $env_name, starting with one call that must confirm the reset date."
  exit 0
fi
if [[ "$step" == first ]]; then record=first; else
  record=${4:?the handover record, or no-record}
  read -rsp "OLD key (not shown): " old; echo
  [[ -n "$old" ]] || { echo "No key given." >&2; exit 2; }
  # A show that doesn't exist, so an old key that still works costs nothing.
  code=$(printf 'header = "X-API-Key: %s"\n' "$old" |
    curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -K - "https://api.movieofthenight.com/v4/shows/tt0000000")
  unset old
  case "$code" in
    401|403) echo "The old key is refused ($code)." ;;
    *) echo "The old key was not refused (HTTP $code). Reset it on the dashboard first. Nothing was changed." >&2; exit 1 ;;
  esac
fi
op motn-activate "$period" "$used" "$record"
echo "Paste the NEW key when asked."
secret put
op config-set motn_enabled 1
echo "MotN is on for $env_name. It makes one call first and goes on once the reply confirms the reset date."
