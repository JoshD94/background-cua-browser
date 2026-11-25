package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/ifuryst/open-browser-use/internal/host"
)

const version = "1.2.0"
const defaultExtensionID = "pnbmoicbkopffjjgfgfglopechaiemkp"
const betaExtensionPublicKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnBLT95WWVnHYH0pOBRH/eP+BWtlKVmLE/RHkERUTI2+PGDSQrbWVabmTw4CZ3yhjko04dijSX2Az8cnp65xh23Dh5mP5TCtiP9LexRFJokd8EsyeFdtKamMYr0hF1ZUc1/8ZpLnetAU65ZMB9VzHQBqpJWeUwuIvecgfRtGklDgJMjnvcq5J6pttZrzWrI/2B0BNufwsTQfEt7qLtDFPHXmUdtZfQbc2EfYFvkXLDAXicYviiocedrsAGIKUxpyQegobhUFL+tNLOuXKBpZlLFQn3xgm5CyGZwN6bueiV/S7reigVTKAMQ8BX0eacT22e8r0UzjsjkugeHOIonIvtQIDAQAB"

var manifestDirs = []string{
	"Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts",
	"Library/Application Support/Google/Chrome/NativeMessagingHosts",
}

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	if isNativeMessagingLaunch(args) {
		return serve(host.DefaultSocketDir, "")
	}
	if len(args) == 0 {
		return errors.New("usage: open-browser-use host | install-manifest | version")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	switch args[0] {
	case "host":
		socketDir := flags.String("socket-dir", host.DefaultSocketDir, "socket directory")
		socketPath := flags.String("socket-path", "", "socket path")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		return serve(*socketDir, *socketPath)
	case "install-manifest":
		extensionID := flags.String("extension-id", defaultExtensionID, "extension id for allowed_origins")
		binary := flags.String("path", "", "native host binary")
		home := flags.String("home", "", "home directory")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		paths, err := installManifest(*extensionID, *binary, *home)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, strings.Join(paths, "\n"))
		return nil
	case "version", "--version", "-v":
		fmt.Fprintln(out, version)
		return nil
	}
	return fmt.Errorf("unknown command %q", args[0])
}

func isNativeMessagingLaunch(args []string) bool {
	for _, arg := range args {
		if strings.HasPrefix(arg, "chrome-extension://") {
			return true
		}
	}
	return false
}

func serve(socketDir string, socketPath string) error {
	return host.NewRelay(host.Config{SocketDir: socketDir, SocketPath: socketPath}, os.Stdin, os.Stdout).Serve(context.Background())
}

func installManifest(extensionID string, binary string, home string) ([]string, error) {
	if home == "" {
		var err error
		if home, err = os.UserHomeDir(); err != nil {
			return nil, err
		}
	}
	if binary == "" {
		var err error
		if binary, err = os.Executable(); err != nil {
			return nil, err
		}
	}
	target, err := filepath.Abs(binary)
	if err != nil {
		return nil, err
	}
	if info, err := os.Stat(target); err != nil {
		return nil, err
	} else if info.IsDir() || info.Mode()&0o111 == 0 {
		return nil, fmt.Errorf("native host binary is not an executable file: %s", target)
	}
	link := filepath.Join(home, "Library/Application Support/OpenBrowserUse/native-host/open-browser-use")
	if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
		return nil, err
	}
	if err := os.Remove(link); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := os.Symlink(target, link); err != nil {
		return nil, err
	}
	payload, err := json.MarshalIndent(map[string]any{
		"name":            host.NativeHostName,
		"description":     "Open Browser Use Chrome native messaging host",
		"type":            "stdio",
		"path":            link,
		"allowed_origins": []string{fmt.Sprintf("chrome-extension://%s/", extensionID)},
	}, "", "  ")
	if err != nil {
		return nil, err
	}
	var written []string
	for _, dir := range manifestDirs {
		path := filepath.Join(home, dir, host.NativeHostName+".json")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(path, append(payload, '\n'), 0o644); err != nil {
			return nil, err
		}
		written = append(written, path)
	}
	return written, nil
}
