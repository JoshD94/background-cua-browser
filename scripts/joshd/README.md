# scripts/joshd

- `stage-mac.sh`: run on Yoga; builds the darwin/arm64 host, copies it and the keyed extension to the Mac, registers
  the host for Brave. Touches no browser window.
- `install-mac.sh`: `stage-mac.sh` plus `brave-agent`, "Brave Agent.app" and the login item.
- `brave-agent`: start, relaunch or check Brave in agent mode (`--load-extension`, `--silent-debugger-extension-api`).

## brave-agent

- `open` (what "Brave Agent.app" runs): bring Brave forward if it is already in agent mode, start it in agent mode if
  it is closed, otherwise relaunch it.
- `start` (login item): start Brave in agent mode only if it is not running; never quits it.
- `relaunch`: quit Brave and reopen it with its tabs in agent mode.
- `status`: print whether the running Brave is in agent mode.

Agent mode is `--load-extension` (a command-line extension exists only while Brave runs with this switch) plus
`--silent-debugger-extension-api`, which hides the "started debugging this browser" bar. The second switch lets any
installed extension with the `debugger` permission debug silently too, so keep only trusted extensions.

`install-mac.sh` bootstraps the login item for the next login; with Brave already running it does nothing now.

