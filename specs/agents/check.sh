#!/usr/bin/env bash
# Run the cases.tsv rows of the given groups (default: all) and fail on any unexpected verdict:
#   check.sh [exhaustive|simulate|controls|durable ...]
# A bfs pass needs exit 0, TLC's completion banner and an empty queue. A -simulate run prints no
# banner: exit 0, its "Finished in" line and no error, violation or deadlock is "pass (simulated)".
# A violation needs exit 12, a trace, and exactly the named invariant. Anything else fails.
# Env: TLA_JAR (required), TRACES and DEPTH for -simulate (50000, 30), CASE_TIMEOUT (seconds, 900).
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
: "${TLA_JAR:?set TLA_JAR to tla2tools.jar}"
traces="${TRACES:-50000}" depth="${DEPTH:-30}" limit="${CASE_TIMEOUT:-900}"
logs="${LOGS:-$(mktemp -d)}"
mkdir -p "$logs"
groups=" ${*:-exhaustive simulate controls durable} "
gnu_time=""
/usr/bin/time -v true >/dev/null 2>&1 && gnu_time=1
status=0
rows=()

while IFS=$'\t' read -r group name spec config mode expected distinct depthWant; do
  [[ -z "$group" || "$group" == \#* || "$groups" != *" $group "* ]] && continue
  log="$logs/$name.log" timing="$logs/$name.time"
  # With several workers, TLC can report a depth one higher than the graph has.
  workers=auto
  [ "$depthWant" = - ] || workers=1
  args=(-deadlock -workers "$workers" -metadir "$logs/$name.states" -config "$here/$config")
  [ "$mode" = simulate ] && args+=(-simulate "num=$traces" -depth "$depth")
  start=$SECONDS
  if [ -n "$gnu_time" ]; then
    /usr/bin/time -v -o "$timing" timeout "$limit" java -XX:+UseParallelGC -DTLA-Library="$here" \
      -cp "$TLA_JAR" tlc2.TLC "${args[@]}" "$here/$spec" >"$log" 2>&1 </dev/null
  else
    timeout "$limit" java -XX:+UseParallelGC -DTLA-Library="$here" \
      -cp "$TLA_JAR" tlc2.TLC "${args[@]}" "$here/$spec" >"$log" 2>&1 </dev/null
  fi
  code=$?
  secs=$((SECONDS - start))
  rss=$(grep -oP 'Maximum resident set size \(kbytes\): \K\d+' "$timing" 2>/dev/null || echo 0)
  violated=$(grep -oP '^Error: Invariant \K\S+(?= is violated)' "$log" | sort -u)
  found=$(grep -oP '\d+(?= distinct states found)' "$log" | tail -1)
  [ "$mode" = simulate ] && found=$(grep -oP 'Progress: \K\d+(?= states checked)' "$log" | tail -1)
  reached=$(grep -oP 'depth of the complete state graph search is \K\d+' "$log" | tail -1)

  if [ "$code" = 124 ]; then got=timeout
  elif grep -q 'OutOfMemoryError' "$log"; then got=out-of-memory
  elif [ "$code" = 0 ] && [ "$mode" = bfs ] && grep -q 'No error has been found' "$log" \
    && grep -q ' 0 states left on queue' "$log"; then got=pass
  elif [ "$code" = 0 ] && [ "$mode" = simulate ] && grep -q '^Finished in' "$log" \
    && ! grep -qE '^Error:|is violated|Deadlock' "$log"; then got="pass (simulated)"
  elif [ "$code" = 12 ] && [ "$(wc -l <<<"$violated")" = 1 ] && [ -n "$violated" ] \
    && grep -q 'The behavior up to this point is' "$log"; then got=$violated
  else got="error (exit $code)"
  fi

  ok=1
  [ "$got" = "$expected" ] || ok=0
  [ "$distinct" = - ] || [ "$found" = "$distinct" ] || ok=0
  [ "$depthWant" = - ] || [ "$reached" = "$depthWant" ] || ok=0
  if [ "$ok" = 0 ]; then
    status=1
    echo "::error::$name: expected $expected${distinct/#-/} ${depthWant/#-/}, got $got ${found:-} ${reached:-}"
    tail -40 "$log"
  fi
  rows+=("| $name | $expected | $got | ${found:--} | ${reached:--} | ${secs}s | $((rss / 1024)) MB |")
done <"$here/cases.tsv"

{
  echo "| case | expected | got | distinct states (simulate: checked) | depth | time | peak RSS |"
  echo "| --- | --- | --- | --- | --- | --- | --- |"
  printf '%s\n' "${rows[@]}"
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
exit "$status"
