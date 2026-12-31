#!/usr/bin/env bash
# Read-only figures about provider monitoring for one backend (#26 §6): how late
# changes were found, what TVMaze's index missed, matches and MotN's quota.
# Usage: scripts/ops/provider-report.sh <dev|beta|prod>
set -euo pipefail
env_name=${1:?backend}
case "$env_name" in dev|beta|prod) ;; *) echo "unknown backend" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../.."
env_flag=(); [[ "$env_name" == dev ]] || env_flag=(--env "$env_name")
npx wrangler d1 execute "nextseason-$env_name-main" --remote --json --command="$(cat "$here/sql/provider-report.sql")" ${env_flag[@]+"${env_flag[@]}"} |
  node -e 'let t = ""; process.stdin.on("data", (d) => t += d).on("end", () => { for (const r of JSON.parse(t)) if (r.results.length) console.table(r.results); })'
