#!/usr/bin/env bash
# Live proof in the user's own Brave: agent tabs open as background tabs in a
# collapsed agent group; his active tabs and the frontmost app must not change.
# Launches no window. Run on the Mac.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-$HOME/Library/Caches/open-browser-use/brave-live-$(date +%H%M%S)}"; mkdir -p "$OUT"
FOCUS="$HOME/Documents/projects/open-computer-use/.build/dev/focus-watch"
sock="$(/usr/bin/python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import agent_tabs; print(agent_tabs.find_socket())' "$here")"
port=$(/usr/bin/python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
/usr/bin/python3 -m http.server "$port" --bind 127.0.0.1 --directory "$HOME/Library/Caches/open-browser-use" >/dev/null 2>&1 & http=$!
"$FOCUS" 60 >"$OUT/focus-watch.log" 2>&1 & fw=$!
trap 'kill $http $fw 2>/dev/null || true' EXIT
sleep 1
OBU_TEST_SILENT=auto /usr/bin/python3 -I "$here/obu_drive.py" "$sock" "http://127.0.0.1:$port/test.html" "$OUT" > "$OUT/result.json"
sleep 1; kill $fw 2>/dev/null || true
echo "out=$OUT"
echo "--- focus-watch ---"; grep -v '^$' "$OUT/focus-watch.log" | awk '{print $1, $2}' | uniq -f1 | head -20
