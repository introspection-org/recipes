#!/bin/sh
# Install the example and start one host locally.
#
#   ./scripts/run.sh --node | --cloudflare | --vercel
#
# Read from the environment, never from arguments:
#   AI_GATEWAY_API_KEY, OPENROUTER_API_KEY, ANTHROPIC_API_KEY
#                      use a real model, through the first one set; a scripted one answers without any
#   AUTH_ISSUER        require a user's JWT from this issuer (AUTH_JWKS_URL, AUTH_AUDIENCE to override)
#   WORKSPACE          give the model a shell on the Vercel host: virtual or sandbox
#   HELLO_MCP_CONNECTOR call the authenticated public hello MCP through this Vercel Connect connector (Node, Vercel)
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

pnpm install

if [ "$host" = cloudflare ]; then
  # `wrangler dev` reads a Worker's variables from this file, not the environment.
  (
    umask 077
    : >.dev.vars
    for name in AI_GATEWAY_API_KEY OPENROUTER_API_KEY ANTHROPIC_API_KEY AGENT_MODEL AUTH_ISSUER AUTH_JWKS_URL AUTH_AUDIENCE TOOL_DELAY_MS MCP_URL; do
      eval "value=\${$name-}"
      [ -z "$value" ] || printf '%s="%s"\n' "$name" "$value" >>.dev.vars
    done
  )
fi

exec pnpm run "$host"
