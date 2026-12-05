#!/usr/bin/env bash
# Copy agent workspace files and bundled skills into ~/.openclaw workspaces (spec §7B.4 install-skills).
# Safe to re-run: overwrites our files only, never deletes OpenClaw's own state in the workspace.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"

install_agent() {
  local agent="$1" skill="$2"
  local ws="$STATE/workspace-$agent"
  mkdir -p "$ws/skills/$skill"
  cp "$ROOT/agents/$agent/"*.md "$ws/"
  cp "$ROOT/openclaw-sunshine/skills/$skill/SKILL.md" "$ws/skills/$skill/SKILL.md"
  rm -f "$ws/BOOTSTRAP.md"   # our persona is predefined; skip the first-run ritual
  echo "installed $agent -> $ws"
}

install_agent sunshine-borrower sunshine-borrower
install_agent sunshine-investor sunshine-investor
