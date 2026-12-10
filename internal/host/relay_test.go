package host

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ifuryst/open-browser-use/internal/wire"
)

func TestRelayRemapsRequestIDs(t *testing.T) {
	hostToExtensionReader, hostToExtensionWriter := net.Pipe()
	defer hostToExtensionReader.Close()
	defer hostToExtensionWriter.Close()
	extensionToHostReader, extensionToHostWriter := net.Pipe()
	defer extensionToHostReader.Close()
	defer extensionToHostWriter.Close()

	socketDir := shortSocketDir(t)
	socketPath := filepath.Join(socketDir, "obu.sock")
	relay := NewRelay(Config{SocketDir: socketDir, SocketPath: socketPath}, extensionToHostReader, hostToExtensionWriter)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() { errCh <- relay.Serve(ctx) }()
	waitForSocket(t, socketPath)

	client, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	if err := wire.WriteJSON(client, map[string]any{
		"jsonrpc": "2.0",
		"id":      7,
		"method":  "getInfo",
	}); err != nil {
		t.Fatal(err)
	}

	var forwarded map[string]any
	if err := wire.ReadJSON(hostToExtensionReader, &forwarded); err != nil {
		t.Fatal(err)
	}
	hostID, ok := forwarded["id"].(string)
	if !ok || hostID == "" || hostID == "7" {
		t.Fatalf("expected remapped host id, got %#v", forwarded["id"])
	}

	if err := wire.WriteJSON(extensionToHostWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      hostID,
		"result":  map[string]any{"type": "extension"},
	}); err != nil {
		t.Fatal(err)
	}

	var response map[string]any
	if err := wire.ReadJSON(client, &response); err != nil {
		t.Fatal(err)
	}
	if response["id"].(float64) != 7 {
		encoded, _ := json.Marshal(response)
		t.Fatalf("expected original client id, got %s", encoded)
	}

	cancel()
	select {
	case <-errCh:
	case <-time.After(time.Second):
		t.Fatal("relay did not stop")
	}
}

func TestRelayBroadcastsExtensionNotificationsToSDKClients(t *testing.T) {
	hostToExtensionReader, hostToExtensionWriter := net.Pipe()
	defer hostToExtensionReader.Close()
	defer hostToExtensionWriter.Close()
	extensionToHostReader, extensionToHostWriter := net.Pipe()
	defer extensionToHostReader.Close()
	defer extensionToHostWriter.Close()

	socketDir := shortSocketDir(t)
	socketPath := filepath.Join(socketDir, "obu.sock")
	relay := NewRelay(Config{SocketDir: socketDir, SocketPath: socketPath}, extensionToHostReader, hostToExtensionWriter)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() { errCh <- relay.Serve(ctx) }()
	waitForSocket(t, socketPath)

	firstClient, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer firstClient.Close()
	secondClient, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer secondClient.Close()
	waitForClients(t, relay, 2)

	notification := map[string]any{
		"jsonrpc": "2.0",
		"method":  "onDownloadChange",
		"params":  map[string]any{"id": "download-1", "status": "started"},
	}
	if err := wire.WriteJSON(extensionToHostWriter, notification); err != nil {
		t.Fatal(err)
	}

	for index, client := range []net.Conn{firstClient, secondClient} {
		_ = client.SetReadDeadline(time.Now().Add(time.Second))
		var received map[string]any
		if err := wire.ReadJSON(client, &received); err != nil {
			t.Fatalf("client %d did not receive notification: %v", index+1, err)
		}
		if received["method"] != "onDownloadChange" {
			encoded, _ := json.Marshal(received)
			t.Fatalf("client %d received unexpected payload: %s", index+1, encoded)
		}
	}

	cancel()
	select {
	case <-errCh:
	case <-time.After(time.Second):
		t.Fatal("relay did not stop")
	}
}

func TestActiveSocketRecordLifecycle(t *testing.T) {
	socketDir := t.TempDir()
	socketPath := filepath.Join(socketDir, "obu.sock")

	if err := WriteActiveSocketRecord(socketDir, socketPath); err != nil {
		t.Fatal(err)
	}
	record, err := ReadActiveSocketRecord(socketDir)
	if err != nil {
		t.Fatal(err)
	}
	if record.SocketPath != socketPath {
		t.Fatalf("expected socket path %q, got %q", socketPath, record.SocketPath)
	}
	if record.PID != os.Getpid() {
		t.Fatalf("expected pid %d, got %d", os.Getpid(), record.PID)
	}
	if record.StartedAt.IsZero() {
		t.Fatal("expected startedAt to be populated")
	}

	if err := RemoveActiveSocketRecord(socketDir, filepath.Join(socketDir, "other.sock")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(ActiveSocketRecordPath(socketDir)); err != nil {
		t.Fatal("record should not be removed for a different socket path")
	}

	if err := RemoveActiveSocketRecord(socketDir, socketPath); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(ActiveSocketRecordPath(socketDir)); !os.IsNotExist(err) {
		t.Fatalf("expected active socket record to be removed, got %v", err)
	}
}

func TestDefaultSocketPathUsesUUIDFilename(t *testing.T) {
	socketDir := t.TempDir()
	relay := NewRelay(Config{SocketDir: socketDir}, nil, nil)
	socketPath := relay.SocketPath()
	if filepath.Dir(socketPath) != socketDir {
		t.Fatalf("expected socket path under %q, got %q", socketDir, socketPath)
	}
	matched, err := regexp.MatchString(
		`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.sock$`,
		filepath.Base(socketPath),
	)
	if err != nil {
		t.Fatal(err)
	}
	if !matched {
		t.Fatalf("expected UUID socket filename, got %q", filepath.Base(socketPath))
	}
}

func TestDefaultSocketDirUsesShortUnixPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows keeps the socket directory under the user temp directory")
	}
	if DefaultSocketDir != "/tmp/open-browser-use" {
		t.Fatalf("expected short default socket dir, got %q", DefaultSocketDir)
	}
	relay := NewRelay(Config{}, nil, nil)
	socketPath := relay.SocketPath()
	if filepath.Dir(socketPath) != DefaultSocketDir {
		t.Fatalf("expected socket path under %q, got %q", DefaultSocketDir, socketPath)
	}
	if len(socketPath) > 100 {
		t.Fatalf("default socket path is too long for macOS sockaddr_un: %q (%d)", socketPath, len(socketPath))
	}
}

func TestDefaultRelayBindsShortUnixSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix socket bind test")
	}
	relay := NewRelay(Config{}, strings.NewReader(""), nil)
	socketPath := relay.SocketPath()
	if len(socketPath) > 100 {
		t.Fatalf("default socket path is too long for macOS sockaddr_un: %q (%d)", socketPath, len(socketPath))
	}

	err := relay.Serve(context.Background())
	if err != nil {
		t.Fatalf("default relay should bind before stdin EOF cleanup, got %v", err)
	}
}

func TestRelayReportsSocketPathLengthOnBindFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix socket bind test")
	}
	longSocketPath := filepath.Join("/tmp", strings.Repeat("obu-long-socket-name-", 8)+".sock")
	relay := NewRelay(Config{SocketPath: longSocketPath}, strings.NewReader(""), nil)

	err := relay.Serve(context.Background())
	if err == nil {
		t.Fatal("expected long Unix socket path bind failure")
	}
	if errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected bind failure after parent dir exists, got %v", err)
	}
	message := err.Error()
	if !strings.Contains(message, "path length") || !strings.Contains(message, longSocketPath) {
		t.Fatalf("expected bind error to include socket path and length, got %v", err)
	}
}

func waitForSocket(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("socket was not created: %s", path)
}

func waitForClients(t *testing.T, relay *Relay, count int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		relay.mu.Lock()
		got := len(relay.clients)
		relay.mu.Unlock()
		if got >= count {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	relay.mu.Lock()
	got := len(relay.clients)
	relay.mu.Unlock()
	t.Fatalf("relay accepted %d clients, want %d", got, count)
}

func shortSocketDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "obu-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.RemoveAll(dir)
	})
	return dir
}

func TestRelaySlowClientDoesNotBlockOthers(t *testing.T) {
	hostToExtensionReader, hostToExtensionWriter := net.Pipe()
	defer hostToExtensionReader.Close()
	defer hostToExtensionWriter.Close()
	extensionToHostReader, extensionToHostWriter := net.Pipe()
	defer extensionToHostReader.Close()
	defer extensionToHostWriter.Close()

	socketDir := shortSocketDir(t)
	socketPath := filepath.Join(socketDir, "obu.sock")
	relay := NewRelay(Config{SocketDir: socketDir, SocketPath: socketPath}, extensionToHostReader, hostToExtensionWriter)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = relay.Serve(ctx) }()
	waitForSocket(t, socketPath)

	idle, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer idle.Close()
	active, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer active.Close()
	time.Sleep(50 * time.Millisecond)

	frame := strings.Repeat("x", 64*1024)
	var extensionWrite sync.Mutex
	go func() {
		for i := 0; i < 1024; i++ {
			extensionWrite.Lock()
			err := wire.WriteJSON(extensionToHostWriter, map[string]any{"jsonrpc": "2.0", "method": "onCDPEvent", "params": map[string]any{"data": frame}})
			extensionWrite.Unlock()
			if err != nil {
				return
			}
		}
	}()
	time.Sleep(500 * time.Millisecond)
	if err := wire.WriteJSON(active, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}); err != nil {
		t.Fatal(err)
	}
	forwardedCh := make(chan string, 1)
	go func() {
		var forwarded map[string]any
		if err := wire.ReadJSON(hostToExtensionReader, &forwarded); err == nil {
			forwardedCh <- forwarded["id"].(string)
		}
	}()
	var hostID string
	select {
	case hostID = <-forwardedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("request was not forwarded while another client was idle")
	}
	go func() {
		extensionWrite.Lock()
		defer extensionWrite.Unlock()
		_ = wire.WriteJSON(extensionToHostWriter, map[string]any{"jsonrpc": "2.0", "id": hostID, "result": "pong"})
	}()
	deadline := time.Now().Add(5 * time.Second)
	_ = active.SetReadDeadline(deadline)
	for {
		var msg map[string]any
		if err := wire.ReadJSON(active, &msg); err != nil {
			t.Fatalf("active client did not get its response: %v", err)
		}
		if id, ok := msg["id"].(float64); ok && id == 1 {
			return
		}
	}
}

func TestRelayNotifiesExtensionOnClientSessionDisconnect(t *testing.T) {
	hostToExtensionReader, hostToExtensionWriter := net.Pipe()
	defer hostToExtensionReader.Close()
	defer hostToExtensionWriter.Close()
	extensionToHostReader, extensionToHostWriter := net.Pipe()
	defer extensionToHostReader.Close()
	defer extensionToHostWriter.Close()

	socketDir := shortSocketDir(t)
	socketPath := filepath.Join(socketDir, "obu.sock")
	relay := NewRelay(Config{SocketDir: socketDir, SocketPath: socketPath}, extensionToHostReader, hostToExtensionWriter)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() { errCh <- relay.Serve(ctx) }()
	waitForSocket(t, socketPath)

	extMsgs := make(chan map[string]any, 16)
	go func() {
		for {
			var msg map[string]any
			if err := wire.ReadJSON(hostToExtensionReader, &msg); err != nil {
				return
			}
			extMsgs <- msg
		}
	}()

	clientA, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	clientB, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer clientB.Close()

	if err := wire.WriteJSON(clientA, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "createTab",
		"params":  map[string]any{"session_id": "cua-42", "turn_id": "t1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := wire.WriteJSON(clientB, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "getTabs",
		"params":  map[string]any{"session_id": "cua-42", "turn_id": "t1"},
	}); err != nil {
		t.Fatal(err)
	}

	waitForMethod := func(want string) map[string]any {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case msg := <-extMsgs:
				if msg["method"] == want {
					return msg
				}
			case <-deadline:
				t.Fatalf("timed out waiting for %s", want)
			}
		}
	}

	seen := map[string]map[string]any{}
	deadline := time.After(2 * time.Second)
	for len(seen) < 3 {
		select {
		case msg := <-extMsgs:
			if m, ok := msg["method"].(string); ok {
				seen[m] = msg
			}
		case <-deadline:
			t.Fatalf("timed out waiting for initial messages, got %#v", seen)
		}
	}
	activeMsg := seen["activeSessions"]
	if activeMsg == nil {
		t.Fatalf("missing activeSessions in %#v", seen)
	}
	ids, _ := activeMsg["params"].(map[string]any)["session_ids"].([]any)
	if len(ids) != 1 || ids[0] != "cua-42" {
		t.Fatalf("expected activeSessions [cua-42], got %#v", activeMsg)
	}

	_ = clientA.Close()
	select {
	case msg := <-extMsgs:
		if msg["method"] == "sessionDisconnected" {
			t.Fatalf("unexpected sessionDisconnected while second connection is open: %#v", msg)
		}
	case <-time.After(150 * time.Millisecond):
	}

	_ = clientB.Close()
	disc := waitForMethod("sessionDisconnected")
	if disc["params"].(map[string]any)["session_id"] != "cua-42" {
		t.Fatalf("expected sessionDisconnected for cua-42, got %#v", disc)
	}
	afterActive := waitForMethod("activeSessions")
	if afterIDs, _ := afterActive["params"].(map[string]any)["session_ids"].([]any); len(afterIDs) != 0 {
		t.Fatalf("expected empty activeSessions after disconnect, got %#v", afterActive)
	}

	cancel()
	select {
	case <-errCh:
	case <-time.After(time.Second):
		t.Fatal("relay did not stop")
	}
}

func TestRelayOrdersSessionNotificationsUnderConcurrentReconnect(t *testing.T) {
	hostToExtensionReader, hostToExtensionWriter := net.Pipe()
	defer hostToExtensionReader.Close()
	defer hostToExtensionWriter.Close()
	extensionToHostReader, extensionToHostWriter := net.Pipe()
	defer extensionToHostReader.Close()
	defer extensionToHostWriter.Close()

	socketDir := shortSocketDir(t)
	socketPath := filepath.Join(socketDir, "obu.sock")
	relay := NewRelay(Config{SocketDir: socketDir, SocketPath: socketPath}, extensionToHostReader, hostToExtensionWriter)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() { errCh <- relay.Serve(ctx) }()
	waitForSocket(t, socketPath)

	var lastActive []string
	var lastActiveMu sync.Mutex
	activeCh := make(chan []string, 64)
	go func() {
		for {
			var msg map[string]any
			if err := wire.ReadJSON(hostToExtensionReader, &msg); err != nil {
				return
			}
			if msg["method"] == "activeSessions" {
				raw, _ := msg["params"].(map[string]any)["session_ids"].([]any)
				ids := make([]string, 0, len(raw))
				for _, v := range raw {
					if s, ok := v.(string); ok {
						ids = append(ids, s)
					}
				}
				lastActiveMu.Lock()
				lastActive = ids
				lastActiveMu.Unlock()
				select {
				case activeCh <- ids:
				default:
				}
			}
		}
	}()

	var prev net.Conn
	for i := 0; i < 8; i++ {
		next, err := net.Dial("unix", socketPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := wire.WriteJSON(next, map[string]any{
			"jsonrpc": "2.0",
			"id":      i + 1,
			"method":  "getTabs",
			"params":  map[string]any{"session_id": "cua-race", "turn_id": "t1"},
		}); err != nil {
			t.Fatal(err)
		}
		if prev != nil {
			_ = prev.Close()
		}
		prev = next
	}
	time.Sleep(100 * time.Millisecond)
	lastActiveMu.Lock()
	got := append([]string(nil), lastActive...)
	lastActiveMu.Unlock()
	if len(got) != 1 || got[0] != "cua-race" {
		t.Fatalf("expected final activeSessions to contain cua-race while last client is connected, got %#v", got)
	}
	_ = prev.Close()

	deadline := time.After(2 * time.Second)
	for {
		select {
		case ids := <-activeCh:
			if len(ids) == 0 {
				cancel()
				<-errCh
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for empty activeSessions after final client closed")
		}
	}
}
