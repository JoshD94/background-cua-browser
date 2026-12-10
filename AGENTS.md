# background-cua-browser

Private fork of Open Browser Use: the Brave extension and native messaging host behind the tab half of `cua`
(background-cua repo). Only Joshua's agents use it; no store releases, packages or upstream PRs. Keep it private.

## Layout

- `apps/chrome-extension/`: MV3 extension. `background.js` speaks JSON-RPC to the native host and serves the
  methods cua calls: getInfo, getTabs, getUserTabs, createTab, navigate, tabStatus, quietAction (snapshot, read,
  fill, click, select, check through `chrome.scripting`, no debugger bar), claimUserTab, finalizeTabs, attach,
  detach, executeCdp, cdpBatch (trusted input), fetchResource (cookie fetch, no download), turnEnded, reloadExtension.
  Agent tabs live in one shared collapsed "ADE" group per window (deliverables stay in "ADE" expanded); a claimed user tab is tracked in `claimedTabs`, never regrouped. Client disconnects close non-deliverable agent tabs via `sessionDisconnected`, and heartbeat sweeps orphaned tabs.
- `cmd/open-browser-use/`: the native host binary: Brave launches it with the extension origin; `host` runs the
  same relay by hand; `install-manifest` writes the Brave and Chrome NativeMessagingHosts manifests (Brave on
  macOS reads Chrome's folder).
- `internal/host`: socket relay (`/tmp/open-browser-use/*.sock`, `active.json`); `internal/wire`: framing.
- `scripts/joshd/`: `stage-mac.sh` (build host for darwin/arm64, rsync the keyed extension, register the host),
  `install-mac.sh` (stage + brave-agent + "Brave Agent.app" + login item), `brave-agent` (relaunches Brave with
  `--load-extension` and `--silent-debugger-extension-api`).

## Verify

`scripts/verify` (Yoga; needs Git and `uvx`): comment check, shellcheck (`scripts/verify` and `scripts/joshd/*.sh`),
gofmt, go vet, go test, `node --check`, `bash -n`, whitespace, extension tests. Go lives at `~/.local/go-toolchain/go/bin`.

## Install (from Yoga)

- Extension only: rsync `apps/chrome-extension/` to the Mac's `~/Library/Application Support/OpenBrowserUse/extension/`
  (excluding tests), set the manifest `key` (see `stage-mac.sh`), then call `reloadExtension` over the host socket.
  Never reload through the Brave UI.
- Host and extension: `scripts/joshd/stage-mac.sh`.

## Landmines

- The manifest `key` pins the extension id `pnbmoicbkopffjjgfgfglopechaiemkp`; without it the native host refuses it.
- Brave must run with `--silent-debugger-extension-api` (brave-agent), or CDP calls show the debugging bar.
- Never act on the user's visible tab; quiet actions only in agent tabs.
- `downloads.onDeterminingFilename` cancels and erases downloads started by agent tabs before Brave can show a save
  sheet on the user's window; `navigate`/`createTab` report them as `download` and cua fetches the file instead.
- No comments in code. A rare weird decision may stay as a comment that starts with `Why:` (agent groups stay
  collapsed; tabs are detached at turn end). `scripts/comment-check/` is a vendored copy of
  `~/.config/agent-setup/tools/comment-check`; update it with that folder's `install` script.
- The relay never blocks on one client: each has an outbound queue and one writer. A full queue drops
  notifications; a response waits at most `responseQueueTimeout`, then that client is closed. A blocking write
  froze every agent when one client stopped reading screencast frames.
