#!/usr/bin/env bash
# Run on the remote host: build the native host for the Mac, stage the keyed extension,
# and register the native host for Brave. Touches no browser window.
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
GO="${GO:-$HOME/.local/go-toolchain/go/bin/go}"
KEY="$(sed -n 's/^const betaExtensionPublicKey = "\(.*\)"$/\1/p' "$repo/cmd/open-browser-use/main.go")"
mkdir -p "$repo/dist/mac"
( cd "$repo" && GOTOOLCHAIN=local GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 "$GO" build -trimpath \
    -ldflags "-s -w" -o dist/mac/open-browser-use ./cmd/open-browser-use )
ssh -o BatchMode=yes mac 'mkdir -p ~/.local/share/open-browser-use/bin "$HOME/Library/Application Support/OpenBrowserUse"'
scp -q "$repo/dist/mac/open-browser-use" mac:.local/share/open-browser-use/bin/open-browser-use.new
ssh -o BatchMode=yes mac 'mv ~/.local/share/open-browser-use/bin/open-browser-use.new ~/.local/share/open-browser-use/bin/open-browser-use'
rsync -a --delete --exclude '*.test.mjs' --exclude fixtures "$repo/apps/chrome-extension/" "mac:Library/Application Support/OpenBrowserUse/extension/"
ssh -o BatchMode=yes mac "python3 -I -c 'import json,sys; p=sys.argv[1]; m=json.load(open(p)); m[\"key\"]=sys.argv[2]; json.dump(m,open(p,\"w\"),indent=2)' \"\$HOME/Library/Application Support/OpenBrowserUse/extension/manifest.json\" '$KEY'"
ssh -o BatchMode=yes mac '~/.local/share/open-browser-use/bin/open-browser-use install-manifest --browser brave --extension-id pnbmoicbkopffjjgfgfglopechaiemkp --path ~/.local/share/open-browser-use/bin/open-browser-use'
