#!/bin/sh
# Check a deployment end to end, through Vercel Authentication on Vercel: the
# agent answers, and calls its hello MCP server; on the scripted model, a
# session also remembers across requests.
#
#   ./scripts/vercel-check.sh                deploy a preview on the scripted model, then check it
#   ./scripts/vercel-check.sh <url>          check a deployment on the scripted model
#   ./scripts/vercel-check.sh --real <url>   check a deployment on a real model
#
# A *.workers.dev URL is checked as the Cloudflare host. Elsewhere, set
# AGUI_PATH to the agent's path when it is not Vercel's /api/ag-ui.
#
# Needs `vercel login` and `vercel link` to deploy and, for a Vercel URL, the
# project's Protection Bypass for Automation secret in VERCEL_AUTOMATION_BYPASS_SECRET,
# in the shell or in .env.local (Settings, Deployment Protection), created
# before the deployment so Vercel sets it in it too.
set -eu
cd "$(dirname "$0")/.."

# `vercel link` writes .env.local; the secret can live there beside its token.
if [ -z "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ] && [ -f .env.local ]; then
  VERCEL_AUTOMATION_BYPASS_SECRET=$(sed -n 's/^VERCEL_AUTOMATION_BYPASS_SECRET=//p' .env.local | tr -d '"')
  export VERCEL_AUTOMATION_BYPASS_SECRET
fi

real=false
if [ "${1:-}" = "--real" ]; then
  real=true
  shift
fi
url=${1:-}
if [ -z "$url" ]; then
  if $real; then
    echo "--real checks a deployment already made: give its URL" >&2
    exit 2
  fi
  # The scripted model answers in the words recall checks, and costs nothing.
  url=$(vercel deploy --yes --env AGENT_MODEL=fake/scripted)
fi
# A Worker has no Vercel Authentication; any other URL may.
case $url in
  *.workers.dev | *.workers.dev/) ;;
  *)
    if [ -z "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ]; then
      echo "Set VERCEL_AUTOMATION_BYPASS_SECRET, in the shell or in .env.local, to the secret under" >&2
      echo "the project's Settings > Deployment Protection > Protection Bypass for Automation." >&2
      exit 2
    fi
    ;;
esac

# Vercel serves the agent at /api/ag-ui, a Worker at its root; AGUI_PATH overrides.
case $url in
  *.workers.dev | *.workers.dev/) path=${AGUI_PATH-} ;;
  *) path=${AGUI_PATH-/api/ag-ui} ;;
esac
endpoint="${url%/}${path}"
echo "checking $endpoint"

# A real model is asked for the call; the scripted one makes it for any message.
if ! out=$(node scripts/try.mjs "$endpoint" "check-$(date +%s)" \
  "Call the echo tool with the message ping, then tell me what it returned."); then
  echo "$out"
  echo "FAIL  the run ended in an error" >&2
  exit 1
fi
echo "$out"
case $out in
  *"tool      Echo: "*) echo "ok    the agent called its hello MCP server" ;;
  *)
    echo "FAIL  no echo from the hello MCP server" >&2
    exit 1
    ;;
esac

# Recall reads the scripted model's own words; a real model's vary.
if ! $real; then
  node scripts/recall.mjs "$endpoint"
fi
