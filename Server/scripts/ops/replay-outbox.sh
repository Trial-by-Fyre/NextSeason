#!/usr/bin/env bash
# Operator replay of dead or parked outbox rows (Phase 1 design §5).
# Writes to the REMOTE main database: run only with the owner's approval.
# Usage: scripts/ops/replay-outbox.sh <dev|beta|prod> <outbox-id|--dead|--parked>
set -euo pipefail
env_name=${1:?backend}; target=${2:?outbox id or --dead/--parked}
case "$env_name" in dev|beta|prod) ;; *) echo "unknown backend" >&2; exit 2 ;; esac
cd "$(dirname "$0")/../.."
env_flag=(); [[ "$env_name" == dev ]] || env_flag=(--env "$env_name")
case "$target" in
  --dead) where="state = 'dead'" ;;
  --parked) where="state = 'parked'" ;;
  *) [[ "$target" =~ ^[0-9a-f-]{36}$ ]] || { echo "bad id" >&2; exit 2; }
     where="id = '$target' AND state IN ('dead','parked')" ;;
esac
# ${arr[@]+...} keeps macOS bash 3.2 happy with an empty array under set -u.
npx wrangler d1 execute "nextseason-$env_name-main" --remote ${env_flag[@]+"${env_flag[@]}"} --command \
  "UPDATE outbox SET state = 'pending', attempts = 0, sweeps = 0, expected_by = NULL,
     lease_owner = NULL, lease_until = NULL, dispatch_id = NULL, run_owner = NULL, run_until = NULL,
     next_attempt_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
   WHERE $where"
