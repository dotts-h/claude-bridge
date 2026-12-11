#!/usr/bin/env bash
# Stops and removes the Claude Bridge worker LaunchAgent, then kills any Claude process the worker left behind.
# Running it when the agent is not installed does nothing.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
label=${1:-com.claude-bridge.worker}
dest="$HOME/Library/LaunchAgents/$label.plist"
if [ ! -f "$dest" ]; then
  echo "$label is not installed."
  exit 0
fi
work_dir=$(plutil -extract WorkingDirectory raw "$dest")
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
rm -f "$dest"
echo "Removed $label."
if [ -f "$repo/dist/worker/main.js" ] && [ -f "$work_dir/worker.config.json" ]; then
  node "$repo/dist/worker/main.js" --config "$work_dir/worker.config.json" --cleanup
fi
