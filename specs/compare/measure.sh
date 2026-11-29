#!/usr/bin/env bash
# Run one check under a time limit and GNU time, and append a row to $RESULTS:
#   measure.sh <tool> <mode> <variant> <expect: violation|ok> <timeout-s> -- <command...>
# The row records the result, wall time, peak memory, what was explored and the trace length.
# Exits non-zero only when the result is wrong: a timeout is recorded, not failed.
set -uo pipefail

tool=$1 mode=$2 variant=$3 expect=$4 limit=$5
shift 6

: "${RESULTS:?}"
log="$RUNNER_TEMP/log-$tool-$mode-$variant.txt"
timing="$RUNNER_TEMP/time-$tool-$mode-$variant.txt"

[ -x /usr/bin/time ] || sudo apt-get install -y -qq time >/dev/null
start=$(date +%s.%N)
/usr/bin/time -v -o "$timing" timeout "$limit" "$@" >"$log" 2>&1
code=$?
wall=$(awk -v a="$start" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }')
rss_kb=$(grep -oP 'Maximum resident set size \(kbytes\): \K\d+' "$timing" || echo 0)
# quint verify talks to an Apalache server it starts; its JVM may not be a reaped child.
java_kb=$(cat /proc/[0-9]*/status 2>/dev/null | grep -oP 'VmHWM:\s+\K\d+' | sort -n | tail -1)
[ "${java_kb:-0}" -gt "$rss_kb" ] && [ "$mode" = verify ] && rss_kb=$java_kb
rss_mb=$((rss_kb / 1024))

cat "$log"

grep_n() { grep -oP "$1" "$log" | tail -1; }
explored="" trace=""
if grep -q 'Command terminated by signal\|timed out' "$timing" 2>/dev/null || [ "$code" = 124 ]; then
  result=timeout
else
  case $tool in
  quint)
    if grep -q '\[violation\]\|failing\|failed' "$log"; then result=violation
    elif grep -q '\[ok\]\|passing' "$log"; then result=ok
    else result=error; fi
    # Quint prints a trace on success too; only a violation's is a counterexample.
    [ "$result" = violation ] && trace=$(grep -c '^\[State ' "$log")
    [ "$trace" = 0 ] && trace=""
    if [ "$mode" = run ]; then
      # "(56ms at 178571 traces/second)" gives the traces sampled.
      ms=$(grep_n '\(\K\d+(?=ms at)') rate=$(grep_n 'at \K\d+(?= traces/second)')
      [ -n "$ms" ] && [ -n "$rate" ] && explored="~$((ms * rate / 1000)) traces"
    elif [ "$mode" = verify ]; then
      explored="every path to ${STEPS:-?} steps"
    fi
    ;;
  tlc)
    if grep -q 'is violated' "$log"; then result=violation
    elif grep -q 'No error has been found' "$log"; then result=ok
    else result=error; fi
    distinct=$(grep_n '\d+(?= distinct states found)')
    depth=$(grep_n 'depth of the complete state graph search is \K\d+')
    explored="${distinct:-?} distinct states${depth:+, depth $depth}"
    trace=$(grep -c '^State [0-9]*:' "$log")
    [ "$trace" = 0 ] && trace=""
    ;;
  p)
    if grep -qP 'Found [1-9]\d* bug' "$log"; then result=violation
    elif grep -q 'Found 0 bug' "$log"; then result=ok
    else result=error; fi
    n=$(grep_n 'Explored \K\d+(?= schedule)') t=$(grep_n 'Explored \K\d+(?= timeline)')
    explored="${n:-?} schedules, ${t:-?} timelines"
    json=$(find "${P_OUT:-/nonexistent}" -name '*.json' 2>/dev/null | grep -v schedule | head -1)
    if [ -n "$json" ]; then
      cp "$json" "${P_OUT}/trace.json"
      trace=$(node -e 'const l=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(l.map(e=>[e.type??e.Type,e.details??e.Details??{}]).filter(([t,d])=>t==="MonitorProcessEvent"&&String(d.event??d.Event).includes("eState")&&String(d.monitor??d.Monitor).includes("InOrder")).length)' "$json")
    fi
    ;;
  esac
fi

echo "| $tool | $mode | $variant | $expect | $result | ${wall}s | ${rss_mb} MB | $explored | ${trace:-} |" >>"$RESULTS"
echo "::notice::$tool $mode $variant: $result (expected $expect) in ${wall}s"

case $result in
"$expect" | timeout) exit 0 ;;
*) exit 1 ;;
esac
