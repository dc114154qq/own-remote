package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/coder/websocket"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const maxProfile = 4 << 20

var encoding = base64.RawURLEncoding.Strict()

//go:embed waiting.vp8
var waitingFrame []byte

type profile struct {
	ID                 string
	Origin             string
	Name               string
	Key                string
	StartupDisplay     json.RawMessage
	KeepSessionOnLock  *bool
	TrustedControllers map[string]struct{ Permissions []string }
}

type envelope struct {
	Kind      string `json:"kind"`
	Session   string `json:"session"`
	Body      string `json:"body"`
	Signature string `json:"signature"`
}

type signal struct {
	Type    string
	Nonce   string
	From    string
	Session string
	Message envelope
}

type offer struct {
	SDP           string
	IssuedAt      int64
	DirectOnly    bool
	Restart       bool
	Proof         *string
	Permissions   []string
	SeparateAudio bool
}

func readProfile(path string) (profile, error) {
	var p profile
	f, err := os.Open(path)
	if err != nil {
		return p, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxProfile+1))
	if err != nil || len(raw) > maxProfile {
		return p, errors.New("invalid profile")
	}
	plain, err := decryptProfile(raw)
	if err != nil {
		return p, err
	}
	defer clear(plain)
	if json.Unmarshal(plain, &p) != nil || p.Name == "" || string(p.StartupDisplay) == "null" ||
		p.KeepSessionOnLock != nil && !*p.KeepSessionOnLock {
		return profile{}, errors.New("boot hosting disabled")
	}
	return p, nil
}

func hostOrigin(origin string) (*url.URL, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("invalid signaling origin")
	}
	return u, nil
}

func passwordBytes(password string) []byte {
	if strings.ContainsRune(password, '\x00') {
		return nil
	}
	text := utf16.Encode([]rune(password))
	defer clear(text)
	if len(text) == 0 || len(text) > 128 {
		return nil
	}
	raw := make([]byte, 2*len(text))
	for i, value := range text {
		binary.LittleEndian.PutUint16(raw[2*i:], value)
	}
	return raw
}

func signInHelper(ctx context.Context, helper, action string, input []byte) bool {
	ctx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()
	command := exec.CommandContext(ctx, helper, action)
	hideProcess(command)
	command.Stdin = bytes.NewReader(input)
	return command.Run() == nil
}

func signedText(from, to string, message envelope) []byte {
	return []byte(strings.Join([]string{"uu-signal-v1", from, to, message.Kind, message.Session, message.Body}, "\n"))
}

func decode(value string, size int) []byte {
	if len(value) != encoding.EncodedLen(size) {
		return nil
	}
	raw, err := encoding.DecodeString(value)
	if err != nil || len(raw) != size || encoding.EncodeToString(raw) != value {
		return nil
	}
	return raw
}

func validMessage(from, to string, message envelope) bool {
	key := decode(from, ed25519.PublicKeySize)
	sig := decode(message.Signature, ed25519.SignatureSize)
	return key != nil && sig != nil && decode(message.Session, 16) != nil &&
		len(message.Body) <= 104<<10 && ed25519.Verify(key, signedText(from, to, message), sig)
}

func directCandidate(line string) bool {
	fields := strings.Fields(line)
	return len(fields) >= 8 && strings.HasPrefix(fields[0], "candidate:") &&
		strings.EqualFold(fields[2], "udp") && fields[6] == "typ" &&
		slices.Contains([]string{"host", "srflx", "prflx"}, fields[7])
}

func onlyDirectCandidates(sdp string) string {
	lines := strings.Split(sdp, "\n")
	return strings.Join(slices.DeleteFunc(lines, func(line string) bool {
		return strings.HasPrefix(line, "a=candidate:") && !directCandidate(line[2:])
	}), "\n")
}

func writeJSON(ctx context.Context, ws *websocket.Conn, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	return ws.Write(ctx, websocket.MessageText, raw)
}

func readSignal(ctx context.Context, ws *websocket.Conn, target *signal) error {
	kind, raw, err := ws.Read(ctx)
	if err == nil && kind == websocket.MessageText {
		return json.Unmarshal(raw, target)
	}
	if err != nil {
		return err
	}
	return errors.New("unexpected signaling data")
}

func answerBootOffer(ctx context.Context, requested offer, stunHost string, permittedInput bool,
	authorize func() bool, submit func([]byte) bool) (*webrtc.PeerConnection, string, error) {
	settings := webrtc.SettingEngine{}
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	conf := webrtc.Configuration{}
	if stunHost != "" {
		conf.ICEServers = []webrtc.ICEServer{{URLs: []string{"stun:" + net.JoinHostPort(stunHost, "3478")}}}
	}
	peer, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(conf)
	if err != nil {
		return nil, "", err
	}
	ok := false
	defer func() {
		if !ok {
			_ = peer.Close()
		}
	}()
	if err = peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: onlyDirectCandidates(requested.SDP)}); err != nil {
		return nil, "", err
	}
	addTrack := func(codec, id, stream string) (*webrtc.TrackLocalStaticSample, error) {
		track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: codec}, id, stream)
		if err != nil {
			return nil, err
		}
		sender, err := peer.AddTrack(track)
		if err != nil {
			return nil, err
		}
		go func() {
			buffer := make([]byte, 1500)
			for {
				if _, _, err := sender.Read(buffer); err != nil {
					return
				}
			}
		}()
		return track, nil
	}
	video, err := addTrack(webrtc.MimeTypeVP8, "waiting-video", "windows-sign-in")
	if err != nil {
		return nil, "", err
	}
	var audio *webrtc.TrackLocalStaticSample
	if strings.Contains(requested.SDP, "\nm=audio ") {
		stream := "windows-sign-in"
		if requested.SeparateAudio {
			stream = "windows-sign-in-audio"
		}
		audio, err = addTrack(webrtc.MimeTypeOpus, "waiting-audio", stream)
		if err != nil {
			return nil, "", err
		}
	}
	var once sync.Once
	peer.OnDataChannel(func(channel *webrtc.DataChannel) {
		if channel.Label() != "input" || !channel.Ordered() || channel.MaxRetransmits() != nil ||
			channel.MaxPacketLifeTime() != nil || channel.Protocol() != "" {
			_ = channel.Close()
			return
		}
		admitted := false
		once.Do(func() { admitted = true })
		if !admitted {
			_ = channel.Close()
			return
		}
		channel.OnOpen(func() {
			state := `{"type":"secure-desktop-state","locked":true}`
			if permittedInput {
				state = `{"type":"secure-desktop-state","locked":true,"canSignIn":true}`
			}
			_ = channel.SendText(state)
		})
		channel.OnMessage(func(packet webrtc.DataChannelMessage) {
			if !permittedInput || !packet.IsString || len(packet.Data) > 864 {
				return
			}
			var req struct{ Type, Password string }
			if json.Unmarshal(packet.Data, &req) != nil || req.Type != "windows-sign-in" {
				return
			}
			password := passwordBytes(req.Password)
			req.Password = ""
			defer clear(password)
			accepted := password != nil && authorize() && submit(password)
			ack := `{"type":"windows-sign-in-result","accepted":false}`
			if accepted {
				ack = `{"type":"windows-sign-in-result","accepted":true}`
			}
			_ = channel.SendText(ack)
		})
	})
	response, err := peer.CreateAnswer(nil)
	if err != nil {
		return nil, "", err
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err = peer.SetLocalDescription(response); err != nil {
		return nil, "", err
	}
	select {
	case <-gathered:
	case <-ctx.Done():
		return nil, "", ctx.Err()
	case <-time.After(2 * time.Second):
	}
	go func() {
		videoTicker := time.NewTicker(500 * time.Millisecond)
		audioTicker := time.NewTicker(20 * time.Millisecond)
		defer videoTicker.Stop()
		defer audioTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-videoTicker.C:
				if peer.ConnectionState() == webrtc.PeerConnectionStateClosed {
					return
				}
				_ = video.WriteSample(media.Sample{Data: waitingFrame, Duration: 500 * time.Millisecond})
			case <-audioTicker.C:
				if audio != nil {
					_ = audio.WriteSample(media.Sample{Data: []byte{0xf8, 0xff, 0xfe}, Duration: 20 * time.Millisecond})
				}
			}
		}
	}()
	ok = true
	return peer, peer.LocalDescription().SDP, nil
}

func serve(ctx context.Context, profilePath, helper string) error {
	p, err := readProfile(profilePath)
	if err != nil {
		return err
	}
	origin, err := hostOrigin(p.Origin)
	if err != nil {
		return err
	}
	raw, err := encoding.DecodeString(p.Key)
	if err != nil {
		return err
	}
	defer clear(raw)
	private, err := x509.ParsePKCS8PrivateKey(raw)
	key, ok := private.(ed25519.PrivateKey)
	if err != nil || !ok || len(key) != ed25519.PrivateKeySize || encoding.EncodeToString(key.Public().(ed25519.PublicKey)) != p.ID {
		return errors.New("invalid device identity")
	}
	defer clear(key)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stunHost := origin.Hostname()
	origin.Scheme, origin.Path = "wss", "/v1/ws"
	ws, _, err := websocket.Dial(ctx, origin.String(), &websocket.DialOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	ws.SetReadLimit(128 << 10)
	authCtx, authCancel := context.WithTimeout(ctx, 8*time.Second)
	defer authCancel()
	var opening signal
	if err = readSignal(authCtx, ws, &opening); err != nil || opening.Type != "challenge" || decode(opening.Nonce, 32) == nil {
		return errors.New("invalid handshake")
	}
	if err = writeJSON(authCtx, ws, map[string]string{"type": "auth", "mode": "windows-boot", "id": p.ID,
		"signature": encoding.EncodeToString(ed25519.Sign(key, []byte("uu-windows-boot-auth-v1\n"+opening.Nonce)))}); err != nil {
		return err
	}
	if err = readSignal(authCtx, ws, &opening); err != nil || opening.Type != "ready" {
		return errors.New("authentication failed")
	}
	authCancel()
	go func() {
		t := time.NewTicker(2 * time.Second)
		defer t.Stop()
		var unavailableSince time.Time
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if signInHelper(ctx, helper, "--boot-sign-in-available", nil) {
					unavailableSince = time.Time{}
				} else if unavailableSince.IsZero() {
					unavailableSince = time.Now()
				} else if time.Since(unavailableSince) >= 24*time.Second {
					cancel()
					return
				}
			}
		}
	}()
	send := func(to, room, kind string, value any) error {
		body, err := json.Marshal(value)
		if err != nil {
			return err
		}
		message := envelope{Kind: kind, Session: room, Body: encoding.EncodeToString(body)}
		message.Signature = encoding.EncodeToString(ed25519.Sign(key, signedText(p.ID, to, message)))
		return writeJSON(ctx, ws, map[string]any{"type": "send", "to": to, "message": message})
	}
	latestGrant := func(from string) []string {
		current, err := readProfile(profilePath)
		if err != nil || current.ID != p.ID || current.Origin != p.Origin {
			return nil
		}
		return current.TrustedControllers[from].Permissions
	}
	var connected *webrtc.PeerConnection
	var peerID, roomID string
	defer func() {
		if connected != nil {
			_ = connected.Close()
		}
	}()
	for {
		var event signal
		if err = readSignal(ctx, ws, &event); err != nil {
			return err
		}
		if event.Type == "session-ended" {
			if connected != nil && event.Session == roomID {
				_ = connected.Close()
				connected, peerID, roomID = nil, "", ""
			}
			continue
		}
		message := event.Message
		from := event.From
		if event.Type != "message" || !validMessage(from, p.ID, message) {
			continue
		}
		body, err := encoding.DecodeString(message.Body)
		if err != nil {
			continue
		}
		switch message.Kind {
		case "offer":
			var remoteOffer offer
			grant := latestGrant(from)
			if json.Unmarshal(body, &remoteOffer) != nil || !remoteOffer.DirectOnly || remoteOffer.Restart ||
				remoteOffer.Proof != nil || !slices.Contains(remoteOffer.Permissions, "view") ||
				absAge(remoteOffer.IssuedAt) > 60_000 || !slices.Contains(grant, "view") || connected != nil ||
				!signInHelper(ctx, helper, "--boot-sign-in-available", nil) {
				_ = send(from, message.Session, "close", map[string]string{"reason": "windows-locked"})
				continue
			}
			control := slices.Contains(grant, "input") && slices.Contains(remoteOffer.Permissions, "input")
			permissions := []string{"view"}
			if control {
				permissions = append(permissions, "input")
			}
			pc, answer, err := answerBootOffer(ctx, remoteOffer, stunHost, control, func() bool {
				scopes := latestGrant(from)
				return slices.Contains(scopes, "view") && slices.Contains(scopes, "input")
			}, func(raw []byte) bool { return signInHelper(ctx, helper, "--boot-sign-in", raw) })
			if err != nil {
				_ = send(from, message.Session, "close", map[string]string{"reason": "windows-locked"})
				continue
			}
			connected, peerID, roomID = pc, from, message.Session
			_ = send(from, roomID, "answer", map[string]any{"sdp": answer, "permissions": permissions, "remembered": true,
				"authorizedPermissions": grant, "issuedAt": time.Now().UnixMilli(), "directOnly": true,
				"separateAudio": remoteOffer.SeparateAudio, "windowsBoot": true})
		case "candidate":
			if connected == nil || from != peerID || message.Session != roomID {
				continue
			}
			var item struct{ Candidate webrtc.ICECandidateInit }
			if json.Unmarshal(body, &item) != nil || len(item.Candidate.Candidate) > 2048 {
				continue
			}
			if directCandidate(item.Candidate.Candidate) {
				_ = connected.AddICECandidate(item.Candidate)
			}
		case "close":
			if connected != nil && from == peerID && message.Session == roomID {
				_ = connected.Close()
				connected, peerID, roomID = nil, "", ""
			}
		}
	}
}

func absAge(ms int64) int64 {
	now := time.Now().UnixMilli()
	if ms > now {
		return ms - now
	}
	if ms <= 0 {
		return now
	}
	return now - ms
}

func main() {
	if len(os.Args) != 3 || !filepath.IsAbs(os.Args[1]) || !filepath.IsAbs(os.Args[2]) {
		os.Exit(2)
	}
	ctx := context.Background()
	// The task scheduler owns this process. Wait for SCM and the active console to settle at boot.
	for {
		if consoleWaitingForLogon() && signInHelper(ctx, os.Args[2], "--boot-sign-in-available", nil) {
			_ = serve(ctx, os.Args[1], os.Args[2])
		}
		time.Sleep(3 * time.Second)
	}
}
