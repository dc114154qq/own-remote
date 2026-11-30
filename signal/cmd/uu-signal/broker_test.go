package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type testDevice struct {
	id  string
	key ed25519.PrivateKey
}

func identity(t *testing.T) testDevice {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	return testDevice{id: encoding.EncodeToString(pub), key: priv}
}

func postEnrollment(t *testing.T, url string, device testDevice, token string) int {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"id": device.id, "name": "设备", "token": token})
	resp, err := http.Post(url+"/v1/enroll", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Error(err)
		return 0
	}
	defer resp.Body.Close()
	return resp.StatusCode
}

func dial(t *testing.T, ctx context.Context, url string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(url, "http")+"/v1/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })
	return conn
}

func expect(t *testing.T, ctx context.Context, conn *websocket.Conn, kind string) map[string]any {
	t.Helper()
	var msg map[string]any
	if err := wsjson.Read(ctx, conn, &msg); err != nil {
		t.Fatal(err)
	}
	if msg["type"] != kind {
		t.Fatalf("expected %s, got %v", kind, msg)
	}
	return msg
}

func send(t *testing.T, ctx context.Context, conn *websocket.Conn, msg any) {
	t.Helper()
	if err := wsjson.Write(ctx, conn, msg); err != nil {
		t.Fatal(err)
	}
}

func signEnvelope(from testDevice, to, kind, session, body string) envelope {
	enc := encoding.EncodeToString([]byte(body))
	message := strings.Join([]string{"uu-signal-v1", from.id, to, kind, session, enc}, "\n")
	return envelope{Kind: kind, Session: session, Body: enc, Signature: encoding.EncodeToString(ed25519.Sign(from.key, []byte(message)))}
}

func TestWindowsDesktopTakesOverBootPresence(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	db, err := openStore(filepath.Join(t.TempDir(), "boot.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	b := newBroker(ctx, db, "", "")
	server := httptest.NewServer(b.routes())
	defer server.Close()
	host, controller := identity(t), identity(t)
	for _, device := range []testDevice{host, controller} {
		token, err := createInvite(db, time.Minute, "boot-test")
		if err != nil {
			t.Fatal(err)
		}
		if got := postEnrollment(t, server.URL, device, token); got != http.StatusOK {
			t.Fatalf("enroll: %d", got)
		}
	}
	connect := func(device testDevice, boot bool, wantReady bool) *websocket.Conn {
		conn := dial(t, ctx, server.URL)
		nonce := expect(t, ctx, conn, "challenge")["nonce"].(string)
		prefix, mode := "uu-auth-v1\n", ""
		if boot {
			prefix, mode = "uu-windows-boot-auth-v1\n", "windows-boot"
		}
		send(t, ctx, conn, request{Type: "auth", ID: device.id, Mode: mode,
			Signature: encoding.EncodeToString(ed25519.Sign(device.key, []byte(prefix+nonce)))})
		if wantReady {
			expect(t, ctx, conn, "ready")
		} else if _, _, err := conn.Read(ctx); err == nil {
			t.Fatal("boot connection displaced the active desktop")
		}
		return conn
	}
	boot := connect(host, true, true)
	viewer := connect(controller, false, true)
	session, err := randomToken(16)
	if err != nil {
		t.Fatal(err)
	}
	offer := signEnvelope(controller, host.id, "offer", session, fmt.Sprintf(`{"issuedAt":%d}`, time.Now().UnixMilli()))
	send(t, ctx, viewer, request{Type: "send", To: host.id, Message: &offer})
	expect(t, ctx, boot, "message")
	desktop := connect(host, false, true)
	ended := expect(t, ctx, viewer, "session-ended")
	if ended["reason"] != "windows-desktop-ready" || ended["session"] != session {
		t.Fatalf("wrong handoff: %v", ended)
	}
	connect(host, true, false)
	session, err = randomToken(16)
	if err != nil {
		t.Fatal(err)
	}
	offer = signEnvelope(controller, host.id, "offer", session, fmt.Sprintf(`{"issuedAt":%d}`, time.Now().UnixMilli()))
	send(t, ctx, viewer, request{Type: "send", To: host.id, Message: &offer})
	expect(t, ctx, desktop, "message")
}

func TestLegacyStoreMigrationKeepsIdentityAndEnrollment(t *testing.T) {
	ctx := context.Background()
	file := filepath.Join(t.TempDir(), "legacy.sqlite")
	legacy, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	_, err = legacy.Exec(`
CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER);
CREATE TABLE invitations(digest BLOB PRIMARY KEY, expires INTEGER NOT NULL);`)
	if err != nil {
		t.Fatal(err)
	}
	existing, next := identity(t), identity(t)
	now := time.Now()
	if _, err := legacy.Exec(`INSERT INTO devices(id,name,created) VALUES(?,'old device name',?)`, existing.id, now.Unix()); err != nil {
		t.Fatal(err)
	}
	token, err := randomToken(32)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(token))
	if _, err := legacy.Exec(`INSERT INTO invitations(digest,expires) VALUES(?,?)`, digest[:], now.Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	if err := legacy.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := openStore(file)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var hasName bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_table_info('devices') WHERE name='name')`).Scan(&hasName); err != nil || hasName {
		t.Fatalf("legacy device names remain: %v, %v", hasName, err)
	}
	if err := enroll(ctx, db, next.id, token); err != nil {
		t.Fatal(err)
	}
	for _, d := range []testDevice{existing, next} {
		if owner, err := registeredOwner(ctx, db, d.id); err != nil || owner != "default" {
			t.Fatalf("migration lost default enrollment: %q, %v", owner, err)
		}
	}
	if err := assignOwner(db, "first", []string{existing.id, identity(t).id}); err == nil {
		t.Fatal("assignment accepted an unregistered identity")
	}
	if owner, err := registeredOwner(ctx, db, existing.id); err != nil || owner != "default" {
		t.Fatalf("partial owner change: %q, %v", owner, err)
	}
	if err := assignOwner(db, "first", []string{existing.id, next.id}); err != nil {
		t.Fatal(err)
	}
	for _, d := range []testDevice{existing, next} {
		if owner, err := registeredOwner(ctx, db, d.id); err != nil || owner != "first" {
			t.Fatalf("assignment lost the registered identity: %q, %v", owner, err)
		}
	}
}

func TestPersonalDevicesAndSecureSession(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	db, err := openStore(filepath.Join(t.TempDir(), "state.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const turnSecret = "testing-only-secret-with-at-least-32-characters"
	b := newBroker(ctx, db, "turn.example.com", turnSecret)
	server := httptest.NewServer(b.routes())
	defer server.Close()
	go b.maintain()
	controller, host := identity(t), identity(t)
	for _, d := range []testDevice{controller, host} {
		token, err := createInvite(db, time.Minute, "alice")
		if err != nil {
			t.Fatal(err)
		}
		if got := postEnrollment(t, server.URL, d, token); got != http.StatusOK {
			t.Fatalf("valid enrollment: %d", got)
		}
		if got := postEnrollment(t, server.URL, identity(t), token); got != http.StatusForbidden {
			t.Fatalf("used token: %d", got)
		}
	}
	oldToken, err := createInvite(db, -time.Minute, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if got := postEnrollment(t, server.URL, identity(t), oldToken); got != http.StatusForbidden {
		t.Fatalf("expired token: %d", got)
	}
	authenticate := func(d testDevice) (*websocket.Conn, map[string]string) {
		conn := dial(t, ctx, server.URL)
		nonce := expect(t, ctx, conn, "challenge")["nonce"].(string)
		sig := ed25519.Sign(d.key, []byte("uu-auth-v1\n"+nonce))
		msg := map[string]string{"type": "auth", "id": d.id, "signature": encoding.EncodeToString(sig)}
		send(t, ctx, conn, msg)
		expect(t, ctx, conn, "ready")
		return conn, msg
	}
	remote, authProof := authenticate(controller)
	desktop, _ := authenticate(host)
	stranger := identity(t)
	otherToken, err := createInvite(db, time.Minute, "bob")
	if err != nil {
		t.Fatal(err)
	}
	if got := postEnrollment(t, server.URL, stranger, otherToken); got != http.StatusOK {
		t.Fatalf("second owner's enrollment: %d", got)
	}
	other, _ := authenticate(stranger)
	replay := dial(t, ctx, server.URL)
	expect(t, ctx, replay, "challenge")
	send(t, ctx, replay, authProof)
	if _, _, err := replay.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("authentication replay: %v", err)
	}
	send(t, ctx, remote, map[string]string{"type": "list"})
	if got := expect(t, ctx, remote, "devices")["devices"].([]any); len(got) != 0 {
		t.Fatalf("empty presence request exposed devices: %v", got)
	}
	send(t, ctx, remote, request{Type: "list", Peers: []string{host.id, stranger.id, host.id}})
	got := expect(t, ctx, remote, "devices")["devices"].([]any)
	if len(got) != 1 {
		t.Fatalf("device presence: %v", got)
	}
	if item := got[0].(map[string]any); len(item) != 2 || item["id"] != host.id || item["online"] != true {
		t.Fatalf("presence exposed other fields or the wrong device: %v", item)
	}
	send(t, ctx, other, request{Type: "list", Peers: []string{host.id, controller.id}})
	if got := expect(t, ctx, other, "devices")["devices"].([]any); len(got) != 0 {
		t.Fatalf("other owner's device presence leaked: %v", got)
	}
	session, err := randomToken(16)
	if err != nil {
		t.Fatal(err)
	}
	turn := map[string]string{"type": "turn", "peer": host.id, "session": session}
	send(t, ctx, remote, turn)
	if got := expect(t, ctx, remote, "error")["code"]; got != "unknown-session" {
		t.Fatalf("out of session TURN: %v", got)
	}
	offerBody := func(fingerprint string, at time.Time) string {
		return fmt.Sprintf(`{"sdp":{"sdp":"a=fingerprint:sha-256 %s"},"issuedAt":%d,"directOnly":true,"relayFallback":true}`, fingerprint, at.UnixMilli())
	}
	now := time.Now()
	crossOffer := signEnvelope(stranger, host.id, "offer", session, offerBody("AA", now))
	send(t, ctx, other, request{Type: "send", To: host.id, Message: &crossOffer})
	if got := expect(t, ctx, other, "error")["code"]; got != "offline" {
		t.Fatalf("cross-owner offer was not rejected: %v", got)
	}
	wake := signEnvelope(stranger, host.id, "wol", session, fmt.Sprintf(`{"issuedAt":%d}`, now.UnixMilli()))
	send(t, ctx, other, request{Type: "send", To: host.id, Message: &wake})
	if got := expect(t, ctx, other, "error")["code"]; got != "offline" {
		t.Fatalf("cross-owner wake was not rejected: %v", got)
	}
	offer := signEnvelope(controller, host.id, "offer", session, offerBody("AA", now))
	tampered := offer
	tampered.Body = encoding.EncodeToString([]byte(offerBody("FF", now)))
	send(t, ctx, remote, request{Type: "send", To: host.id, Message: &tampered})
	if got := expect(t, ctx, remote, "error")["code"]; got != "invalid-message" {
		t.Fatalf("fingerprint tampering: %v", got)
	}
	stale := signEnvelope(controller, host.id, "offer", session, offerBody("AA", now.Add(-2*time.Minute)))
	send(t, ctx, remote, request{Type: "send", To: host.id, Message: &stale})
	if got := expect(t, ctx, remote, "error")["code"]; got != "invalid-message" {
		t.Fatalf("stale signed offer: %v", got)
	}
	send(t, ctx, remote, request{Type: "send", To: host.id, Message: &offer})
	if got := expect(t, ctx, desktop, "message")["from"]; got != controller.id {
		t.Fatalf("forwarded device: %v", got)
	}
	send(t, ctx, remote, turn)
	if got := expect(t, ctx, remote, "error")["code"]; got != "turn-disabled" {
		t.Fatalf("TURN before peer consent: %v", got)
	}
	relayAnswer := `{"sdp":{"sdp":"a=fingerprint:sha-256 BB"},"directOnly":true,"relayFallback":true}`
	answer := signEnvelope(host, controller.id, "answer", session, relayAnswer)
	send(t, ctx, desktop, request{Type: "send", To: controller.id, Message: &answer})
	expect(t, ctx, remote, "message")
	send(t, ctx, other, turn)
	if got := expect(t, ctx, other, "error")["code"]; got != "unknown-session" {
		t.Fatalf("cross-owner TURN credentials leaked: %v", got)
	}
	send(t, ctx, remote, turn)
	servers := expect(t, ctx, remote, "ice")["iceServers"].([]any)
	credentials := servers[1].(map[string]any)
	username := credentials["username"].(string)
	mac := hmac.New(sha1.New, []byte(turnSecret))
	_, _ = mac.Write([]byte(username))
	if credentials["credential"] != base64.StdEncoding.EncodeToString(mac.Sum(nil)) {
		t.Fatal("TURN secret format differs from coturn")
	}
	openAnother := func(allowRelay bool) string {
		id, err := randomToken(16)
		if err != nil {
			t.Fatal(err)
		}
		env := signEnvelope(controller, host.id, "offer", id, offerBody("AA", time.Now()))
		send(t, ctx, remote, request{Type: "send", To: host.id, Message: &env})
		expect(t, ctx, desktop, "message")
		body := `{"sdp":{"sdp":"a=fingerprint:sha-256 BB"},"directOnly":true}`
		if allowRelay {
			body = relayAnswer
		}
		reply := signEnvelope(host, controller.id, "answer", id, body)
		send(t, ctx, desktop, request{Type: "send", To: controller.id, Message: &reply})
		expect(t, ctx, remote, "message")
		return id
	}
	requestRelay := func(id string) {
		send(t, ctx, remote, map[string]string{"type": "turn", "peer": host.id, "session": id})
	}
	closeAnother := func(id string) {
		env := signEnvelope(controller, host.id, "close", id, `{}`)
		send(t, ctx, remote, request{Type: "send", To: host.id, Message: &env})
		expect(t, ctx, desktop, "message")
	}
	declined := openAnother(false)
	requestRelay(declined)
	if got := expect(t, ctx, remote, "error")["code"]; got != "turn-disabled" {
		t.Fatalf("TURN without bilateral consent: %v", got)
	}
	closeAnother(declined)
	second, third := openAnother(true), openAnother(true)
	requestRelay(second)
	expect(t, ctx, remote, "ice")
	requestRelay(third)
	if got := expect(t, ctx, remote, "error")["code"]; got != "turn-capacity" {
		t.Fatalf("TURN concurrent room cap: %v", got)
	}
	closeAnother(second)
	requestRelay(third)
	expect(t, ctx, remote, "ice")
	closeAnother(third)
	if err := revoke(db, controller.id); err != nil {
		t.Fatal(err)
	}
	if got := expect(t, ctx, desktop, "session-ended"); got["session"] != session || got["reason"] != "device-revoked" {
		t.Fatalf("revocation did not notify the host with the final reason: %v", got)
	}
	send(t, ctx, desktop, request{Type: "list", Peers: []string{controller.id}})
	if got := expect(t, ctx, desktop, "devices")["devices"].([]any); len(got) != 0 {
		t.Fatalf("revoked peer remained in the device list: %v", got)
	}
	rejoin := dial(t, ctx, server.URL)
	nonce := expect(t, ctx, rejoin, "challenge")["nonce"].(string)
	sig := ed25519.Sign(controller.key, []byte("uu-auth-v1\n"+nonce))
	send(t, ctx, rejoin, map[string]string{"type": "auth", "id": controller.id, "signature": encoding.EncodeToString(sig)})
	if _, _, err := rejoin.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("revoked peer could authenticate with a fresh challenge: %v", err)
	}
}

func TestEnrollmentTokenCannotWinTwice(t *testing.T) {
	db, err := openStore(filepath.Join(t.TempDir(), "state.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	server := httptest.NewServer(newBroker(context.Background(), db, "", "").routes())
	defer server.Close()
	token, err := createInvite(db, time.Minute, "default")
	if err != nil {
		t.Fatal(err)
	}
	clients := []testDevice{identity(t), identity(t)}
	var wg sync.WaitGroup
	status := make([]int, len(clients))
	for index, device := range clients {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status[index] = postEnrollment(t, server.URL, device, token)
		}()
	}
	wg.Wait()
	if status[0]+status[1] != http.StatusOK+http.StatusForbidden {
		t.Fatalf("single-use invitation got %v", status)
	}
}

func TestWolRelayAndStaleRejection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	db, err := openStore(filepath.Join(t.TempDir(), "state.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	b := newBroker(ctx, db, "", "")
	server := httptest.NewServer(b.routes())
	defer server.Close()
	go b.maintain()

	controller, relayHost := identity(t), identity(t)
	for _, d := range []testDevice{controller, relayHost} {
		token, err := createInvite(db, time.Minute, "default")
		if err != nil {
			t.Fatal(err)
		}
		if got := postEnrollment(t, server.URL, d, token); got != http.StatusOK {
			t.Fatalf("enroll: %d", got)
		}
	}
	authenticate := func(d testDevice) *websocket.Conn {
		conn := dial(t, ctx, server.URL)
		nonce := expect(t, ctx, conn, "challenge")["nonce"].(string)
		sig := ed25519.Sign(d.key, []byte("uu-auth-v1\n"+nonce))
		send(t, ctx, conn, map[string]string{"type": "auth", "id": d.id, "signature": encoding.EncodeToString(sig)})
		expect(t, ctx, conn, "ready")
		return conn
	}
	remote := authenticate(controller)
	lanHelper := authenticate(relayHost)

	reqID, err := randomToken(16)
	if err != nil {
		t.Fatal(err)
	}
	staleWol := signEnvelope(controller, relayHost.id, "wol", reqID, fmt.Sprintf(`{"mac":"AA:BB:CC:DD:EE:FF","issuedAt":%d}`, time.Now().Add(-2*time.Minute).UnixMilli()))
	send(t, ctx, remote, request{Type: "send", To: relayHost.id, Message: &staleWol})
	if got := expect(t, ctx, remote, "error")["code"]; got != "invalid-message" {
		t.Fatalf("stale wol: %v", got)
	}

	validWol := signEnvelope(controller, relayHost.id, "wol", reqID, fmt.Sprintf(`{"mac":"AA:BB:CC:DD:EE:FF","issuedAt":%d}`, time.Now().UnixMilli()))
	send(t, ctx, remote, request{Type: "send", To: relayHost.id, Message: &validWol})
	gotWol := expect(t, ctx, lanHelper, "message")
	if gotWol["from"] != controller.id {
		t.Fatalf("wol sender mismatch: %v", gotWol["from"])
	}

	reply := signEnvelope(relayHost, controller.id, "wol-result", reqID, `{"ok":true}`)
	send(t, ctx, lanHelper, request{Type: "send", To: controller.id, Message: &reply})
	gotReply := expect(t, ctx, remote, "message")
	if gotReply["from"] != relayHost.id {
		t.Fatalf("wol-result sender mismatch: %v", gotReply["from"])
	}
}
