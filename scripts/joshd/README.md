# joshd/brave: Brave + background-tab agent layer

Fork of [iFurySt/open-browser-use](https://github.com/iFurySt/open-browser-use) (MIT, credit to iFurySt).
Changes on this branch:

- CLI: Brave is a supported browser (`--browser brave`) on macOS, Linux and Windows profile roots;
  `install-manifest --browser brave` writes Brave's NativeMessagingHosts file.
- Extension: `quietAction` (snapshot/read/fill/click/select/check through `chrome.scripting`, no debugger,
  so no "started debugging this browser" bar); `getUserTabs` returns `active` and `windowId`;
  agent tab groups stay collapsed unless the user is looking at one of their tabs.
- `agent_tabs.py`: CLI + Python SDK (`agent-tabs`), quiet path by default, CDP for trusted input,
  screenshots and screencast recording, auto-detach when the browser lacks
  `--silent-debugger-extension-api`.
- `agent_tabs_mcp.py`: stdio MCP server `browser_tabs` over the SDK.
- `brave-agent`: launcher that (re)starts Brave with `--silent-debugger-extension-api`.
- `install-mac.sh` (run on the remote host), `stage-mac.sh`, and the headless proof
  `run-all-headless.sh` / `headless-bg-test.sh` / `obu_drive.py` (Chrome for Testing and Brave,
  `--headless=new`, throwaway profiles, focus-watch check, waits for 600 s of user idle).

The extension is keyed with the upstream beta public key, so its id is `pnbmoicbkopffjjgfgfglopechaiemkp`.
