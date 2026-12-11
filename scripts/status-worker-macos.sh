#!/usr/bin/env bash
# Shows whether the Claude Bridge worker LaunchAgent is installed and running. Exits 1 when it is not installed.
set -euo pipefail

label=${1:-com.claude-bridge.worker}
dest="$HOME/Library/LaunchAgents/$label.plist"
if [ ! -f "$dest" ]; then
  echo "$label is not installed."
  exit 1
fi
echo "plist: $dest"
launchctl print "gui/$(id -u)/$label" | grep -E '^\s*(state|pid|last exit code|runs) =' || echo "$label is installed but not loaded."
