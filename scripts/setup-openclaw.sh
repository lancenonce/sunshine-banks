#!/usr/bin/env bash
# One-time OpenClaw setup for Sunshine, after `openclaw onboard` (run by a human: it needs --accept-risk consent).
# Re-runnable: skips the agent if it already exists.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! openclaw agents list 2>/dev/null | grep -q "sunshine-borrower"; then
  openclaw agents add sunshine-borrower --non-interactive \
    --workspace "$HOME/.openclaw/workspace-sunshine-borrower" --model deepseek/deepseek-v4-pro
fi

if ! openclaw agents list 2>/dev/null | grep -q "sunshine-investor"; then
  openclaw agents add sunshine-investor --non-interactive \
    --workspace "$HOME/.openclaw/workspace-sunshine-investor" --model deepseek/deepseek-v4-pro
fi

# After the agents exist, so our SOUL/skills overwrite the first-run workspace files.
"$ROOT/scripts/install-agents.sh"

openclaw config patch --file "$ROOT/openclaw/sunshine.patch.json5"
openclaw config validate
