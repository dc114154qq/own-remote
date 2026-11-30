package main

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha1"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type envelope struct {
	Kind      string `json:"kind"`
	Session   string `json:"session"`
	Body      string `json:"body"`
	Signature string `json:"signature"`
}

type request struct {
	Type      string    `json:"type"`
	ID        string    `json:"id"`
	Signature string    `json:"signature"`
	Mode      string    `json:"mode,omitempty"`
	To        string    `json:"to"`
	Peer      string    `json:"peer"`
	Peers     []string  `json:"peers"`
	Session   string    `json:"session"`
	Message   *envelope `json:"message"`
}

type peer struct {
	id     string
	owner  string
	conn   *websocket.Conn
	ctx    context.Context
	cancel context.CancelFunc
	queue  chan any
	boot   bool
}

type room struct {
	controller *peer
	host       *peer
	expires    time.Time
	answered   bool
	relayOptIn bool
	signatures map[string]struct{}
}

func (r *room) other(p *peer) *peer {
	if p == r.controller {
		return r.host
	}
	if p == r.host {
		return r.controller
	}
	return nil
}

type quota struct {
	count   int
	expires time.Time
}

type broker struct {
	ctx        context.Context
	db         *sql.DB
	turnHost   string
	turnSecret string
	upgrades   chan struct{}
	mu         sync.Mutex
	clients    map[string]*peer
	rooms      map[string]*room
	closed     map[string]time.Time
	turnRooms  map[string]struct{}
	limits     map[string]quota
}

func newBroker(ctx context.Context, db *sql.DB, turnHost, turnSecret string) *broker {
	return &broker{
		ctx: ctx, db: db, turnHost: turnHost, turnSecret: turnSecret,
		upgrades: make(chan struct{}, 128), clients: make(map[string]*peer), rooms: make(map[string]*room),
		closed: make(map[string]time.Time), turnRooms: make(map[string]struct{}), limits: make(map[string]quota),
	}
}

func (b *broker) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := b.db.PingContext(r.Context()); err != nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		writeHTTP(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /v1/enroll", b.enroll)
	mux.HandleFunc("GET /v1/ws", b.serveWS)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
}

func writeHTTP(w http.ResponseWriter, code int, response any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(response)
}

func (b *broker) allow(r *http.Request, category string, limit int, window time.Duration) bool {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	key := category + ":" + ip
	now := time.Now()
	b.mu.Lock()
	defer b.mu.Unlock()
	current, exists := b.limits[key]
	if !exists && len(b.limits) >= 4096 {
		return false
	}
	if !now.Before(current.expires) {
		current = quota{expires: now.Add(window)}
	}
	if current.count >= limit {
		return false
	}
	current.count++
	b.limits[key] = current
	return true
}

func (b *broker) enroll(w http.ResponseWriter, r *http.Request) {
	if !b.allow(r, "enroll", 20, 15*time.Minute) {
		writeHTTP(w, http.StatusTooManyRequests, map[string]string{"error": "rate-limit"})
		return
	}
	var form struct {
		ID    string `json:"id"`
		Name  string `json:"name"`
		Token string `json:"token"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&form); err != nil || decoder.Decode(new(any)) != io.EOF {
		writeHTTP(w, http.StatusBadRequest, map[string]string{"error": "invalid-request"})
		return
	}
	_, keyOK := decodeToken(form.ID, ed25519.PublicKeySize)
	_, tokenOK := decodeToken(form.Token, 32)
	if !keyOK || !tokenOK {
		writeHTTP(w, http.StatusBadRequest, map[string]string{"error": "invalid-request"})
		return
	}
	switch err := enroll(r.Context(), b.db, form.ID, form.Token); {
	case errors.Is(err, errEnrollment):
		writeHTTP(w, http.StatusForbidden, map[string]string{"error": "invalid-enrollment"})
	case err != nil:
		log.Print("enrollment storage failure")
		writeHTTP(w, http.StatusServiceUnavailable, map[string]string{"error": "unavailable"})
	default:
		writeHTTP(w, http.StatusOK, map[string]any{"ok": true, "id": form.ID})
	}
}

func readRequest(ctx context.Context, conn *websocket.Conn) (request, error) {
	var msg request
	method, data, err := conn.Read(ctx)
	if err != nil {
		return msg, err
	}
	if method != websocket.MessageText {
		return msg, errors.New("text required")
	}
	return msg, json.Unmarshal(data, &msg)
}

func writeWS(ctx context.Context, conn *websocket.Conn, msg any) error {
	deadline, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return conn.Write(deadline, websocket.MessageText, data)
}

func (b *broker) serveWS(w http.ResponseWriter, r *http.Request) {
	if !b.allow(r, "connect", 60, time.Minute) {
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}
	select {
	case b.upgrades <- struct{}{}:
		defer func() { <-b.upgrades }()
	default:
		http.Error(w, "server busy", http.StatusServiceUnavailable)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(128 << 10)
	ctx, cancel := context.WithTimeout(b.ctx, 8*time.Second)
	defer cancel()
	nonce, err := randomToken(32)
	if err != nil || writeWS(ctx, conn, map[string]string{"type": "challenge", "nonce": nonce}) != nil {
		return
	}
	msg, err := readRequest(ctx, conn)
	key, ok := decodeToken(msg.ID, ed25519.PublicKeySize)
	sig, valid := decodeToken(msg.Signature, ed25519.SignatureSize)
	boot := msg.Mode == "windows-boot"
	prefix := "uu-auth-v1\n"
	if boot {
		prefix = "uu-windows-boot-auth-v1\n"
	}
	if err != nil || msg.Type != "auth" || msg.Mode != "" && !boot || !ok || !valid || !ed25519.Verify(key, []byte(prefix+nonce), sig) {
		b.logAuthFailure(r)
		_ = conn.Close(websocket.StatusPolicyViolation, "authentication failed")
		return
	}
	owner, err := registeredOwner(ctx, b.db, msg.ID)
	if err != nil || owner == "" {
		b.logAuthFailure(r)
		_ = conn.Close(websocket.StatusPolicyViolation, "authentication failed")
		return
	}
	cancel()
	lifetime, closePeer := context.WithCancel(b.ctx)
	p := &peer{id: msg.ID, owner: owner, conn: conn, ctx: lifetime, cancel: closePeer, queue: make(chan any, 128), boot: boot}
	p.queue <- map[string]string{"type": "ready"}
	b.mu.Lock()
	previous := b.clients[p.id]
	if boot && previous != nil && previous.ctx.Err() == nil {
		b.mu.Unlock()
		closePeer()
		_ = conn.Close(websocket.StatusPolicyViolation, "device already online")
		return
	}
	b.clients[p.id] = p
	if previous != nil && previous.boot && !boot {
		b.disconnectLocked(previous, "windows-desktop-ready")
		previous = nil
	}
	b.mu.Unlock()
	if previous != nil {
		previous.cancel()
	}
	defer b.disconnect(p)
	go p.writeLoop()
	go p.keepAlive()
	budget := quota{}
	for {
		msg, err := readRequest(lifetime, conn)
		if err != nil {
			return
		}
		now := time.Now()
		if !now.Before(budget.expires) {
			budget = quota{expires: now.Add(time.Minute)}
		}
		budget.count++
		if budget.count > 240 {
			return
		}
		switch msg.Type {
		case "list":
			b.list(p, msg.Peers)
		case "send":
			b.forward(p, msg.To, msg.Message)
		case "turn":
			b.issueTURN(p, msg.Peer, msg.Session)
		default:
			p.error("unknown-type", "")
		}
	}
}

func (b *broker) logAuthFailure(r *http.Request) {
	if b.allow(r, "auth-log", 3, time.Minute) {
		ip, _, err := net.SplitHostPort(r.RemoteAddr)
		if err == nil {
			log.Printf("event=authentication_failed source=%q", ip)
		}
	}
}

func (p *peer) writeLoop() {
	for {
		select {
		case <-p.ctx.Done():
			return
		case msg := <-p.queue:
			if err := writeWS(p.ctx, p.conn, msg); err != nil {
				p.cancel()
				return
			}
		}
	}
}

func (p *peer) keepAlive() {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(p.ctx, 5*time.Second)
			err := p.conn.Ping(ctx)
			cancel()
			if err != nil {
				p.cancel()
				return
			}
		}
	}
}

func (p *peer) send(msg any) bool {
	select {
	case <-p.ctx.Done():
		return false
	case p.queue <- msg:
		return true
	default:
		p.cancel()
		return false
	}
}

func (p *peer) error(code, session string) {
	p.send(map[string]string{"type": "error", "code": code, "session": session})
}

func (b *broker) disconnect(p *peer) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.disconnectLocked(p, "")
}

func (b *broker) disconnectLocked(p *peer, reason string) {
	p.cancel()
	if b.clients[p.id] == p {
		delete(b.clients, p.id)
	}
	for id, r := range b.rooms {
		if other := r.other(p); other != nil {
			event := map[string]string{"type": "session-ended", "session": id}
			if reason != "" {
				event["reason"] = reason
			}
			other.send(event)
			b.endRoom(id)
		}
	}
}

// endRoom must be called with b.mu held.
func (b *broker) endRoom(id string) {
	delete(b.rooms, id)
	delete(b.turnRooms, id)
	b.closed[id] = time.Now().Add(2 * time.Minute)
}

func (b *broker) list(p *peer, ids []string) {
	if len(ids) > 2000 {
		p.error("invalid-list", "")
		return
	}
	type presence struct {
		ID     string `json:"id"`
		Online bool   `json:"online"`
	}
	items := make([]presence, 0, len(ids))
	b.mu.Lock()
	if b.clients[p.id] == p && p.ctx.Err() == nil {
		seen := make(map[string]bool, len(ids))
		for _, id := range ids {
			other := b.clients[id]
			if !seen[id] && other != nil && other != p && other.owner == p.owner && other.ctx.Err() == nil {
				items = append(items, presence{ID: id, Online: true})
				seen[id] = true
			}
		}
	}
	b.mu.Unlock()
	p.send(map[string]any{"type": "devices", "devices": items})
}

func validEnvelope(from, to string, env *envelope) bool {
	if env == nil || to == from || len(env.Body) > 104<<10 {
		return false
	}
	key, keyOK := decodeToken(from, ed25519.PublicKeySize)
	_, targetOK := decodeToken(to, ed25519.PublicKeySize)
	_, sessionOK := decodeToken(env.Session, 16)
	sig, sigOK := decodeToken(env.Signature, ed25519.SignatureSize)
	if !keyOK || !targetOK || !sessionOK || !sigOK {
		return false
	}
	switch env.Kind {
	case "offer", "answer", "candidate", "close", "wol", "wol-result":
	default:
		return false
	}
	if (env.Kind == "wol" || env.Kind == "wol-result") && len(env.Body) > 2048 {
		return false
	}
	body, err := encoding.DecodeString(env.Body)
	if err != nil || !json.Valid(body) || encoding.EncodeToString(body) != env.Body {
		return false
	}
	if env.Kind == "offer" || env.Kind == "wol" {
		var offer struct {
			IssuedAt int64 `json:"issuedAt"`
		}
		if err := json.Unmarshal(body, &offer); err != nil {
			return false
		}
		age := time.Since(time.UnixMilli(offer.IssuedAt))
		if age < -time.Minute || age > time.Minute {
			return false
		}
	}
	lines := strings.Join([]string{"uu-signal-v1", from, to, env.Kind, env.Session, env.Body}, "\n")
	return ed25519.Verify(key, []byte(lines), sig)
}

func relayOptIn(env *envelope) bool {
	body, err := encoding.DecodeString(env.Body)
	if err != nil {
		return false
	}
	var preference struct {
		DirectOnly    bool `json:"directOnly"`
		RelayFallback bool `json:"relayFallback"`
		Restart       bool `json:"restart"`
	}
	return json.Unmarshal(body, &preference) == nil &&
		preference.DirectOnly && preference.RelayFallback && !preference.Restart
}

func (b *broker) forward(p *peer, to string, env *envelope) {
	if !validEnvelope(p.id, to, env) {
		p.error("invalid-message", "")
		return
	}
	b.mu.Lock()
	other := b.clients[to]
	if b.clients[p.id] != p || p.ctx.Err() != nil || other == nil || other.owner != p.owner || other.ctx.Err() != nil {
		b.mu.Unlock()
		p.error("offline", env.Session)
		return
	}
	if env.Kind == "wol" || env.Kind == "wol-result" {
		delivered := other.send(map[string]any{"type": "message", "from": p.id, "message": env})
		b.mu.Unlock()
		if !delivered {
			p.error("offline", env.Session)
		} else if env.Kind == "wol" {
			b.audit(p.ctx, "wol-relay", p.id, to)
		}
		return
	}
	r := b.rooms[env.Session]
	now := time.Now()
	firstOffer := r == nil && env.Kind == "offer" && len(b.rooms) < 128 && len(b.closed) < 4096 && !now.Before(b.closed[env.Session])
	if firstOffer {
		r = &room{controller: p, host: other, expires: now.Add(90 * time.Second),
			relayOptIn: relayOptIn(env), signatures: make(map[string]struct{})}
		b.rooms[env.Session] = r
	}
	if r == nil || !now.Before(r.expires) || r.other(p) != other || env.Kind == "offer" && r.controller != p || env.Kind == "answer" && r.host != p {
		b.mu.Unlock()
		p.error("unknown-session", env.Session)
		return
	}
	if _, exists := r.signatures[env.Signature]; exists {
		b.mu.Unlock()
		return
	}
	if len(r.signatures) >= 2048 && env.Kind != "close" {
		b.mu.Unlock()
		p.error("session-message-limit", env.Session)
		return
	}
	r.signatures[env.Signature] = struct{}{}
	if env.Kind == "answer" && !r.answered {
		r.answered = true
		r.relayOptIn = r.relayOptIn && relayOptIn(env)
		r.expires = now.Add(12 * time.Hour)
	}
	if env.Kind == "close" {
		b.endRoom(env.Session)
	}
	delivered := other.send(map[string]any{"type": "message", "from": p.id, "message": env})
	b.mu.Unlock()
	if !delivered {
		p.error("offline", env.Session)
	}
	if firstOffer || env.Kind == "close" {
		b.audit(p.ctx, "session-"+env.Kind, p.id, to)
	}
}

func (b *broker) audit(ctx context.Context, event, id, other string) {
	_, _ = b.db.ExecContext(ctx, `INSERT INTO audit(at,event,device,peer) VALUES(?,?,?,?)`, time.Now().Unix(), event, id, other)
}

func (b *broker) issueTURN(p *peer, remote, id string) {
	b.mu.Lock()
	r := b.rooms[id]
	if r == nil || !time.Now().Before(r.expires) || b.clients[p.id] != p || p.ctx.Err() != nil {
		b.mu.Unlock()
		p.error("unknown-session", id)
		return
	}
	other := r.other(p)
	if other == nil || other.id != remote || b.clients[remote] != other || other.ctx.Err() != nil {
		b.mu.Unlock()
		p.error("unknown-session", id)
		return
	}
	if !r.answered || !r.relayOptIn {
		b.mu.Unlock()
		p.error("turn-disabled", id)
		return
	}
	if b.turnSecret == "" {
		b.mu.Unlock()
		p.error("turn-unavailable", id)
		return
	}
	if _, granted := b.turnRooms[id]; !granted && len(b.turnRooms) >= 2 {
		b.mu.Unlock()
		p.error("turn-capacity", id)
		return
	}
	deadline := time.Now().Add(15 * time.Minute)
	b.turnRooms[id] = struct{}{}
	b.mu.Unlock()
	username := strconv.FormatInt(deadline.Unix(), 10) + ":" + id + ":" + p.id
	mac := hmac.New(sha1.New, []byte(b.turnSecret)) // coturn's REST credential format
	_, _ = mac.Write([]byte(username))
	p.send(map[string]any{
		"type": "ice", "session": id, "iceServers": []any{
			map[string]any{"urls": []string{"stun:" + b.turnHost + ":3478"}},
			map[string]any{
				"urls":     []string{fmt.Sprintf("turn:%s:3478?transport=udp", b.turnHost), fmt.Sprintf("turns:%s:5349?transport=tcp", b.turnHost)},
				"username": username, "credential": base64.StdEncoding.EncodeToString(mac.Sum(nil)),
			},
		},
	})
}

func (b *broker) maintain() {
	check := time.NewTicker(time.Second)
	cleanup := time.NewTicker(time.Minute)
	defer check.Stop()
	defer cleanup.Stop()
	for {
		select {
		case <-b.ctx.Done():
			return
		case <-check.C:
			b.mu.Lock()
			checked := make([]*peer, 0, len(b.clients))
			for _, p := range b.clients {
				checked = append(checked, p)
			}
			b.mu.Unlock()
			if len(checked) == 0 {
				continue
			}
			items, err := devices(b.ctx, b.db)
			if err != nil {
				continue
			}
			active := make(map[string]string, len(items))
			for _, item := range items {
				active[item.ID] = item.Owner
			}
			b.mu.Lock()
			for _, p := range checked {
				if b.clients[p.id] != p {
					continue
				}
				owner, enrolled := active[p.id]
				if !enrolled {
					b.disconnectLocked(p, "device-revoked")
				} else if owner != p.owner {
					b.disconnectLocked(p, "device-owner-changed")
				}
			}
			b.mu.Unlock()
		case now := <-cleanup.C:
			b.mu.Lock()
			for key, value := range b.limits {
				if !now.Before(value.expires) {
					delete(b.limits, key)
				}
			}
			for id, r := range b.rooms {
				if !now.Before(r.expires) {
					event := map[string]string{"type": "session-ended", "session": id, "reason": "expired"}
					r.controller.send(event)
					r.host.send(event)
					b.endRoom(id)
				}
			}
			for id, until := range b.closed {
				if !now.Before(until) {
					delete(b.closed, id)
				}
			}
			b.mu.Unlock()
			prune(b.ctx, b.db)
		}
	}
}
