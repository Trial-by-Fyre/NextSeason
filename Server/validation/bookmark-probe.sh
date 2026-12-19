#!/usr/bin/env bash
# Probe: characterize how `d1 time-travel info --timestamp` maps a time to a
# bookmark (the Dec 19 hosted drill restored to a state earlier than the
# requested timestamp). Its results describe Cloudflare's behavior; the
# recovery procedure must not depend on any observed discrepancy as a bound. Owner-run with approval. Creates ONE throwaway D1
# database (nextseason-probe), writes a numbered row every 20 s, then restores
# to bookmarks taken three ways and counts the rows that survive. Deletes the
# database at the end. About 10 minutes. Output: validation/probe.json.
set -uo pipefail
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false CI=1
db=nextseason-probe; out=validation/probe.json; work=$(mktemp -d)
here=$PWD
wr() { (cd "$work" && npx --prefix "$here" wrangler "$@"); }
sql() { wr d1 execute "$db" --remote --json --command="$1"; }
cleanup() { wr d1 delete "$db" -y 2>&1 | tail -1; wr d1 list 2>/dev/null | grep -q "$db" && echo "LEFTOVER: $db" || echo "cleanup ok"; }
trap cleanup EXIT
wr d1 create "$db" | tail -2
sql "CREATE TABLE probe (n INTEGER PRIMARY KEY, at TEXT NOT NULL)" > /dev/null
rows='[]'
for n in 1 2 3 4 5 6 7 8 9 10 11 12; do
  sql "INSERT INTO probe (n, at) VALUES ($n, strftime('%Y-%m-%dT%H:%M:%fZ','now'))" > /dev/null
  after=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  bm_now=$(wr d1 time-travel info "$db" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).bookmark??"")}catch{}})')
  rows=$(node -e 'const r=JSON.parse(process.argv[1]);r.push({n:+process.argv[2],after:process.argv[3],bookmark_now:process.argv[4]});console.log(JSON.stringify(r))' "$rows" "$n" "$after" "$bm_now")
  echo "row $n at $after"
  sleep 20
done
count() { sql "SELECT COUNT(*) AS c FROM probe" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(String(o[o.length-1].results[0].c))})'; }
results='[]'
for n in 3 6 9; do
  row=$(node -e 'const r=JSON.parse(process.argv[1]).find(x=>x.n==+process.argv[2]);console.log(JSON.stringify(r))' "$rows" "$n")
  ts=$(node -e 'console.log(JSON.parse(process.argv[1]).after)' "$row")
  ts5=$(node -e 'console.log(new Date(Date.parse(JSON.parse(process.argv[1]).after)+5000).toISOString())' "$row")
  bm_now=$(node -e 'console.log(JSON.parse(process.argv[1]).bookmark_now)' "$row")
  for kind in bookmark_now timestamp timestamp_plus5s; do
    case $kind in
      bookmark_now) bm=$bm_now ;;
      timestamp) bm=$(wr d1 time-travel info "$db" --timestamp="$ts" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).bookmark??"")}catch{}})') ;;
      timestamp_plus5s) bm=$(wr d1 time-travel info "$db" --timestamp="$ts5" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).bookmark??"")}catch{}})') ;;
    esac
    [[ -n "$bm" ]] || { echo "no bookmark for $kind n=$n"; continue; }
    wr d1 time-travel restore "$db" --bookmark="$bm" > /dev/null 2>&1
    c=$(count)
    echo "after row $n, $kind -> $c rows (expected $n)"
    results=$(node -e 'const r=JSON.parse(process.argv[1]);r.push({n:+process.argv[2],kind:process.argv[3],bookmark:process.argv[4],rows:+process.argv[5]});console.log(JSON.stringify(r))' "$results" "$n" "$kind" "$bm" "$c")
  done
done
node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({writes:JSON.parse(process.argv[2]),restores:JSON.parse(process.argv[3])},null,2))' "$out" "$rows" "$results"
echo "Results in $out"
