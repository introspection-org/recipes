#!/bin/sh
# Ask a session `what is N * 2`, stop the host with Ctrl+C, start it again, and
# ask `what is last answer - 1` from a new client that sends no history. Only
# the session's storage can answer 2N - 1, so this shows it survives the
# restart. A session never asked must then find no last answer.
#
#   ./scripts/recall-restart.sh --node | --cloudflare | --vercel [--manual]
#
# By default the script runs the host and sends it SIGINT, which is what Ctrl+C
# sends. With --manual you run the host yourself (./scripts/run.sh --<host> in
# another terminal) and press Ctrl+C there when told to. Either way the test
# fails unless a different process is listening on the port for the second
# turn. The scripted model answers: ANTHROPIC_API_KEY is ignored. N is asked
# for in a terminal, read from NUMBER, or else random. PORT moves the Node and
# Vercel hosts off their default ports (8787, 3000).
set -eu

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

host=
manual=false
for arg in "$@"; do
  case "$arg" in
    --node | --cloudflare | --vercel) host=${arg#--} ;;
    --manual) manual=true ;;
    *) usage ;;
  esac
done
[ -n "$host" ] || usage

cd "$(dirname "$0")/.."

case "$host" in
  vercel) port=${PORT:-3000} path=/api/ag-ui ;;
  node) port=${PORT:-8787} path=/ ;;
  cloudflare) port=8787 path=/ ;;
esac
url=http://localhost:$port$path
log=$(mktemp "${TMPDIR:-/tmp}/recall-restart.XXXXXX")
server=

# The process listening on the port, empty when none is or `lsof` cannot see it.
listener() { lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -n 1; }

answers() { [ "$(curl -s -o /dev/null -w '%{http_code}' "$url" || true)" != 000 ]; }

# What tells one run of the host from the next: the process on the port, or,
# where that cannot be read, the launcher this script started.
serving() {
  pid=$(listener)
  echo "${pid:-${server:+launcher $server}}"
}

# Wait up to 90s for the port to answer HTTP.
wait_up() {
  i=0
  while ! answers; do
    i=$((i + 1))
    if [ "$i" -gt 90 ]; then
      echo "FAIL  nothing answered at $url after 90s (host log: $log)" >&2
      exit 1
    fi
    sleep 1
  done
}

# Wait up to 20s for nothing to listen on the port, nor answer on it.
wait_down() {
  i=0
  while [ -n "$(listener)" ] || answers; do
    i=$((i + 1))
    if [ "$i" -gt 20 ]; then
      echo "FAIL  the host still listens on :$port 20s after Ctrl+C" >&2
      exit 1
    fi
    sleep 1
  done
}

start() {
  # A job of its own process group, so SIGINT reaches pnpm and every child,
  # as Ctrl+C in a terminal does.
  set -m
  # The key is set empty, not unset: `next dev` loads a variable missing from
  # the environment out of `.env*` files, which may hold a real key, but leaves
  # one that is set, even empty, alone. An empty key selects the scripted model.
  if [ "$host" = vercel ]; then
    ANTHROPIC_API_KEY='' pnpm run vercel --port "$port" >>"$log" 2>&1 &
  elif [ "$host" = cloudflare ]; then
    # `wrangler dev` reads a Worker's variables from `.dev.vars`, which an
    # earlier `run.sh --cloudflare` may have left a key in. An empty value
    # here overrides it and leaves that file alone.
    pnpm run cloudflare --var ANTHROPIC_API_KEY: >>"$log" 2>&1 &
  else
    ANTHROPIC_API_KEY='' PORT="$port" pnpm run "$host" >>"$log" 2>&1 &
  fi
  server=$!
  set +m
  wait_up
}

# SIGINT to a process and everything it started, children first.
interrupt_tree() {
  for child in $(pgrep -P "$1" 2>/dev/null); do
    interrupt_tree "$child"
  done
  kill -s INT "$1" 2>/dev/null || true
}

stop() {
  [ -n "$server" ] || return 0
  # Without a terminal a shell turns job control off and the host has no
  # process group of its own, so the signal goes to each of its processes.
  kill -s INT -- "-$server" 2>/dev/null || interrupt_tree "$server"
  wait "$server" 2>/dev/null || true
  server=
}
trap stop EXIT INT TERM

if [ -n "$(listener)" ] && [ "$manual" = false ]; then
  echo "FAIL  something already listens on :$port; stop it or use --manual" >&2
  exit 1
fi

number=${NUMBER:-}
if [ -z "$number" ] && [ -t 0 ]; then
  printf 'Pick a whole number to double: '
  read -r number
fi
[ -n "$number" ] || number=$(awk 'BEGIN { srand(); print int(2 + rand() * 98) }')
case "$number" in
  '' | *[!0-9-]* | ?*-*)
    echo "FAIL  $number is not a whole number" >&2
    exit 2
    ;;
esac
echo "N = $number: expect $((number * 2)), then $((number * 2 - 1))"

pnpm install --silent

echo "== 1. start the $host host"
if [ "$manual" = true ]; then
  echo "   Start it in another terminal, with an empty key so the scripted model answers:"
  echo "   ANTHROPIC_API_KEY='' ./scripts/run.sh --$host"
  wait_up
else
  start
fi
before=$(serving)
echo "   listening on :$port as pid $before"

echo "== 2. ask the first question"
status=0
first=$(node scripts/recall.mjs "$url" --number "$number" --first 2>&1) || status=$?
echo "$first" | sed 's/^/   /'
[ "$status" -eq 0 ] || exit "$status"
session=$(echo "$first" | sed -n 's/^session //p')
[ -n "$session" ] || {
  echo "FAIL  the first turn named no session" >&2
  exit 1
}

echo "== 3. Ctrl+C the host"
if [ "$manual" = true ]; then
  echo "   Press Ctrl+C in the host's terminal now."
else
  stop
fi
wait_down
echo "   stopped: nothing listens on :$port"

echo "== 4. start the host again"
if [ "$manual" = true ]; then
  echo "   Start it again in that terminal: ANTHROPIC_API_KEY='' ./scripts/run.sh --$host"
  wait_up
else
  start
fi
after=$(serving)
echo "   listening on :$port as pid $after"
if [ -z "$after" ]; then
  echo "FAIL  cannot tell which process serves :$port (is lsof installed?), so not that it restarted" >&2
  exit 1
fi
if [ "$after" = "$before" ]; then
  echo "FAIL  the same process ($before) still serves; the host did not restart" >&2
  exit 1
fi

echo "== 5. ask the follow-up from a new client, on session $session"
status=0
second=$(node scripts/recall.mjs "$url" --number "$number" "$session" 2>&1) || status=$?
echo "$second" | sed 's/^/   /'
[ "$status" -eq 0 ] || exit "$status"

echo "== 6. control: the same follow-up on a session never asked"
status=0
control=$(node scripts/recall.mjs "$url" --fresh 2>&1) || status=$?
echo "$control" | sed 's/^/   /'
[ "$status" -eq 0 ] || exit "$status"
echo "ok    session $session answered $((number * 2 - 1)) from storage after a restart"
