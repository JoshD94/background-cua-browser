# 2026-11-24 joshd/brave: Brave support, quiet actions, agent-tabs

- Added Brave profile roots to the CLI (macOS/Linux/Windows) and made the Linux manifest path follow `--browser`.
- Extension: `quietAction` via chrome.scripting (no debugger infobar), `active`/`windowId` in user tabs,
  collapsed agent groups when no grouped tab is active.
- Added `scripts/joshd/` (agent-tabs CLI/SDK, browser_tabs MCP, brave-agent launcher, installers, headless tests).
