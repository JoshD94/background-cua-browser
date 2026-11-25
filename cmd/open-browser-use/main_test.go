package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNativeMessagingLaunch(t *testing.T) {
	if !isNativeMessagingLaunch([]string{"chrome-extension://abc/"}) || isNativeMessagingLaunch([]string{"host"}) {
		t.Fatal("native messaging launch detection is wrong")
	}
}

func TestInstallManifestWritesBraveAndChromeManifests(t *testing.T) {
	home := t.TempDir()
	binary := filepath.Join(home, "open-browser-use")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run([]string{"install-manifest", "--home", home, "--path", binary, "--extension-id", "abc"}, &out); err != nil {
		t.Fatal(err)
	}
	paths := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(paths) != 2 {
		t.Fatalf("want 2 manifests, got %v", paths)
	}
	for _, path := range paths {
		var manifest map[string]any
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, &manifest); err != nil {
			t.Fatal(err)
		}
		link := manifest["path"].(string)
		if target, err := os.Readlink(link); err != nil || target != binary {
			t.Fatalf("link %s -> %s (%v)", link, target, err)
		}
		if origins := manifest["allowed_origins"].([]any); origins[0] != "chrome-extension://abc/" {
			t.Fatalf("origins %v", origins)
		}
	}
}

func TestUnknownCommand(t *testing.T) {
	if err := run([]string{"call"}, &bytes.Buffer{}); err == nil {
		t.Fatal("want an error")
	}
}
