# scripts/joshd

- `stage-mac.sh`: run on Yoga; builds the darwin/arm64 host, copies it and the keyed extension to the Mac, registers
  the host for Brave. Touches no browser window.
- `install-mac.sh`: `stage-mac.sh` plus `brave-agent`, "Brave Agent.app" and the login item.
- `brave-agent`: start, relaunch or check Brave in agent mode (`--load-extension`, `--silent-debugger-extension-api`).
