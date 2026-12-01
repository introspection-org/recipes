#!/bin/sh
# Install the example and start one host locally.
#
#   ./scripts/run.sh --node | --cloudflare | --vercel
#
# Read from the environment, never from arguments:
#   ANTHROPIC_API_KEY  use a real model; a scripted one answers without it
#   TOOL_DELAY_MS      make the tool wait, to leave time to stop the host mid-run
#   MCP_URL            call an MCP server other than the host's own
set -eu

usage() {
  sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

[ $# -eq 1 ] || usage
case "$1" in
  --node | --cloudflare | --vercel) host=${1#--} ;;
  *) usage ;;
esac

cd "$(dirname "$0")/.."

if [ ! -f ../../dist/ag-ui/index.js ]; then
  echo "Building the AG-UI adapter from this checkout..." >&2
  (cd ../.. && pnpm install && pnpm build:ts)
fi
pnpm install

if [ "$host" = cloudflare ]; then
  # `wrangler dev` reads a Worker's variables from this file, not the environment.
  (
    umask 077
    : >.dev.vars
    for name in ANTHROPIC_API_KEY TOOL_DELAY_MS MCP_URL; do
      eval "value=\${$name-}"
      [ -z "$value" ] || printf '%s="%s"\n' "$name" "$value" >>.dev.vars
    done
  )
fi

exec pnpm run "$host"
