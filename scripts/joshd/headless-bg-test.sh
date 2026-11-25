#!/usr/bin/env bash
# Background-tab proof on the Mac, with no visible window:
# Chrome for Testing in --headless=new with the extension and native host,
# driven only through the extension. Waits until the user has been idle >= 600 s.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
case "${BROWSER:-cft}" in
  cft) BIN="$HOME/Library/Caches/open-browser-use/cft/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" ;;
  brave) BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" ;;
esac
EXT="$HOME/Library/Application Support/OpenBrowserUse/extension"
HOST="$HOME/.local/share/open-browser-use/bin/open-browser-use"
FOCUS="$HOME/Documents/projects/open-computer-use/.build/dev/focus-watch"
EXT_ID="pnbmoicbkopffjjgfgfglopechaiemkp"
OUT="${OUT:-$PWD/out}/${BROWSER:-cft}"; mkdir -p "$OUT"
work="$(mktemp -d "${TMPDIR:-/tmp}/obu-test.XXXX")"
profile="$work/profile"
pids=()
cleanup() {
  for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  pkill -f -- "--user-data-dir=$profile" 2>/dev/null || true
  sleep 1; pkill -9 -f -- "--user-data-dir=$profile" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

idle_s() { echo $(( $(/usr/sbin/ioreg -c IOHIDSystem -d 4 | sed -n 's/.*"HIDIdleTime" = \([0-9]*\).*/\1/p' | head -1) / 1000000000 )); }
deadline=$(( $(date +%s) + ${WAIT_MIN:-25} * 60 ))
until [ "$(idle_s || echo 0)" -ge 600 ]; do
  [ "$(date +%s)" -ge "$deadline" ] && { echo "NOT_IDLE: the user stayed active; retry later"; exit 75; }
  sleep 20
done
echo "idle=$(idle_s)s, starting"

mkdir -p "$profile/NativeMessagingHosts"
cat > "$profile/NativeMessagingHosts/com.ifuryst.open_browser_use.extension.json" <<JSON
{"name":"com.ifuryst.open_browser_use.extension","description":"Open Browser Use test host","path":"$HOST","type":"stdio","allowed_origins":["chrome-extension://$EXT_ID/"]}
JSON

port=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$HOME/Library/Caches/open-browser-use" >"$work/http.log" 2>&1 & pids+=($!)
"$FOCUS" 120 >"$OUT/focus-watch.log" 2>&1 & pids+=($!)
sleep 1
started=$(date +%s)
"$BIN" --headless=new --user-data-dir="$profile" --no-first-run --no-default-browser-check \
  --use-mock-keychain --password-store=basic --window-size=1280,900 \
  --disable-features=DisableLoadExtensionCommandLineSwitch \
  --disable-extensions-except="$EXT" --load-extension="$EXT" \
  "http://127.0.0.1:$port/test.html?user" >"$work/chrome.log" 2>&1 & pids+=($!)

sock=""
for _ in $(seq 1 100); do
  for s in /tmp/open-browser-use/*.sock; do
    [ -S "$s" ] && [ "$(stat -f %m "$s")" -ge "$started" ] && sock="$s"
  done
  [ -n "$sock" ] && break; sleep 0.2
done
[ -n "$sock" ] || { echo "NO_SOCKET"; tail -30 "$work/chrome.log"; ls -la "$profile" | head; exit 1; }
echo "socket=$sock"
sleep 1
python3 -I "$here/obu_drive.py" "$sock" "http://127.0.0.1:$port/test.html" "$OUT" | tee "$OUT/result.json"
sleep 2
kill "${pids[2]}" 2>/dev/null || true
pkill -f -- "--user-data-dir=$profile" || true
echo "--- focus-watch (frontmost app + pointer changes) ---"
cat "$OUT/focus-watch.log"
echo "--- frontmost apps seen ---"
initial="$(sed -n 's/.*front=\([^(]*\).*/\1/p' "$OUT/focus-watch.log" | head -1)"
seen="$(grep -v 'front=' "$OUT/focus-watch.log" | awk '{print $2}' | sort -u)"
echo "initial=$initial"; echo "$seen"
if [ -z "$initial" ]; then echo "FOCUS_UNKNOWN"; exit 3; fi
if echo "$seen" | grep -v -x -F "$initial" | grep -q .; then echo "FOCUS_FAIL"; exit 2; fi
echo "FOCUS_OK"
