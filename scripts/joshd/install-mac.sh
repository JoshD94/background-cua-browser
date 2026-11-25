#!/usr/bin/env bash
# Run on the remote host. Installs everything on the Mac without touching any browser window:
# native host + Brave registration (Brave 1.100 reads Chrome's NativeMessagingHosts folder), keyed extension folder, agent-tabs CLI/SDK,
# browser_tabs MCP server, brave-agent launcher and "Brave Agent.app".
# Registers the MCP server for personal Claude on the Mac and on the remote host.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
"$here/stage-mac.sh"
scp -q "$here/agent_tabs.py" "$here/agent_tabs_mcp.py" mac:.local/share/open-browser-use/
scp -q "$here/brave-agent" mac:.local/bin/brave-agent
ssh -o BatchMode=yes mac 'bash -s' <<'MAC'
set -euo pipefail
chmod +x ~/.local/bin/brave-agent ~/.local/share/open-browser-use/agent_tabs.py
cat > ~/.local/bin/agent-tabs <<'SH'
#!/bin/sh
exec /usr/bin/python3 -I "$HOME/.local/share/open-browser-use/agent_tabs.py" "$@"
SH
chmod +x ~/.local/bin/agent-tabs
app="$HOME/Applications/Brave Agent.app"
mkdir -p "$HOME/Applications"
rm -rf "$app"
osacompile -o "$app" -e 'do shell script "$HOME/.local/bin/brave-agent open > /dev/null 2>&1 &"'
cp "/Applications/Brave Browser.app/Contents/Resources/app.icns" "$app/Contents/Resources/applet.icns" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Set :CFBundleName Brave Agent" "$app/Contents/Info.plist" 2>/dev/null || true
# Login item: start Brave in agent mode at login if it is not already running (never quits it).
plist="$HOME/Library/LaunchAgents/org.open-browser-use.brave-agent.plist"
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>org.open-browser-use.brave-agent</string>
  <key>ProgramArguments</key><array><string>$HOME/.local/bin/brave-agent</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
PLIST
# Register for the next login only (bootstrap would run it now; Brave is already running, so it would be a no-op anyway).
launchctl bootout "gui/$(id -u)/org.open-browser-use.brave-agent" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null || true
~/.local/bin/claude mcp remove -s user browser_tabs >/dev/null 2>&1 || true
~/.local/bin/claude mcp add -s user browser_tabs -- /usr/bin/python3 -I "$HOME/.local/share/open-browser-use/agent_tabs_mcp.py"
MAC
CLAUDE_CONFIG_DIR="$HOME/.claude-personal" claude mcp remove -s user browser_tabs >/dev/null 2>&1 || true
CLAUDE_CONFIG_DIR="$HOME/.claude-personal" claude mcp add -s user browser_tabs -- ssh -o BatchMode=yes mac '/usr/bin/python3 -I ~/.local/share/open-browser-use/agent_tabs_mcp.py'
