#!/usr/bin/env bash
# Installs the Claude Bridge worker as a launchd LaunchAgent that starts at login and restarts after a crash.
# Run after `npm ci` and `npm run build`. --work-dir holds .env (WORKER_TOKEN) and worker.config.json; the
# log goes to <work-dir>/worker.log. Running it again with the same settings changes nothing.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

repo=$(cd "$(dirname "$0")/.." && pwd)
label=com.claude-bridge.worker
work_dir=$repo
dry_run=0
while [ $# -gt 0 ]; do
  case $1 in
    --label) label=$2; shift 2 ;;
    --work-dir) work_dir=$2; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    *) echo "usage: $0 [--work-dir DIR] [--label LABEL] [--dry-run]" >&2; exit 2 ;;
  esac
done
case $work_dir in /*) ;; *) work_dir="$PWD/$work_dir" ;; esac
node=$(command -v node || true)

xml() { local s=$1; s=${s//&/&amp;}; s=${s//</&lt;}; s=${s//>/&gt;}; printf '%s' "$s"; }

render() {
  local t
  t=$(<"$repo/scripts/launchd/worker.plist.template")
  t=${t//@LABEL@/$(xml "$label")}
  t=${t//@NODE@/$(xml "${node:-/usr/local/bin/node}")}
  t=${t//@REPO@/$(xml "$repo")}
  t=${t//@WORKDIR@/$(xml "$work_dir")}
  t=${t//@PATH@/$(xml "$PATH")}
  printf '%s\n' "$t"
}

if [ "$dry_run" = 1 ]; then
  render
  exit 0
fi

[ -n "$node" ] || { echo "node is not on PATH" >&2; exit 1; }
if [ -n "${ANTHROPIC_API_KEY+x}" ] || [ -n "$(launchctl getenv ANTHROPIC_API_KEY 2>/dev/null)" ]; then
  echo "ANTHROPIC_API_KEY is set. Remove it first; the worker refuses to run with it." >&2
  exit 1
fi
for f in "$repo/dist/worker/main.js" "$work_dir/.env" "$work_dir/worker.config.json"; do
  [ -f "$f" ] || { echo "Missing $f. Build and configure first (see README)." >&2; exit 1; }
done

dest="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
tmp=$(mktemp)
render >"$tmp"
plutil -lint "$tmp" >/dev/null
if [ -f "$dest" ] && cmp -s "$tmp" "$dest" && launchctl print "$domain/$label" >/dev/null 2>&1; then
  rm -f "$tmp"
  echo "$label is already installed with these settings."
  exit 0
fi
mkdir -p "$(dirname "$dest")"
launchctl bootout "$domain/$label" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl print "$domain/$label" >/dev/null 2>&1 || break
  sleep 1
done
mv "$tmp" "$dest"
launchctl bootstrap "$domain" "$dest"
echo "Installed and started $label. Log: $work_dir/worker.log. Check it with: scripts/status-worker-macos.sh"
