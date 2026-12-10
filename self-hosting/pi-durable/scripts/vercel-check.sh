#!/bin/sh
# Deploy a Vercel preview on the scripted model and check it end to end,
# through Vercel Authentication: the agent calls its hello MCP server, and a
# session remembers across requests.
#
#   ./scripts/vercel-check.sh          deploy a preview, then check it
#   ./scripts/vercel-check.sh <url>    check a deployment already made
#
# Needs `vercel login`, `vercel link`, and the project's Protection Bypass for
# Automation secret in VERCEL_AUTOMATION_BYPASS_SECRET, in the shell or in
# .env.local (Settings, Deployment Protection), created before the deployment
# so Vercel sets it in it too.
set -eu
cd "$(dirname "$0")/.."

# `vercel link` writes .env.local; the secret can live there beside its token.
if [ -z "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ] && [ -f .env.local ]; then
  VERCEL_AUTOMATION_BYPASS_SECRET=$(sed -n 's/^VERCEL_AUTOMATION_BYPASS_SECRET=//p' .env.local | tr -d '"')
  export VERCEL_AUTOMATION_BYPASS_SECRET
fi

if [ -z "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ]; then
  echo "Set VERCEL_AUTOMATION_BYPASS_SECRET, in the shell or in .env.local, to the secret under" >&2
  echo "the project's Settings > Deployment Protection > Protection Bypass for Automation." >&2
  exit 2
fi

url=${1:-}
if [ -z "$url" ]; then
  # The scripted model answers in the words recall checks, and costs nothing.
  url=$(vercel deploy --yes --env AGENT_MODEL=fake/scripted)
fi
endpoint="${url%/}/api/ag-ui"
echo "checking $endpoint"

out=$(node scripts/try.mjs "$endpoint" "check-$(date +%s)" hello)
echo "$out"
case $out in
  *"Echo: hello"*) echo "ok    the agent called its hello MCP server" ;;
  *)
    echo "FAIL  no echo from the hello MCP server" >&2
    exit 1
    ;;
esac

node scripts/recall.mjs "$endpoint"
