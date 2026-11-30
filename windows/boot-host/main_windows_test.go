package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestPasswordEncoding(t *testing.T) {
	for _, invalid := range []string{"", "a\x00b", strings.Repeat("a", 129), strings.Repeat("🙂", 65)} {
		if passwordBytes(invalid) != nil {
			t.Fatal("accepted an invalid password")
		}
	}
	if encoded := passwordBytes("用🙂"); len(encoded) != 6 {
		t.Fatalf("UTF-16 width = %d", len(encoded))
	}
}

func TestBootDeskUsesOrdinaryWebRTCAndChecksSignInPermission(t *testing.T) {
	for _, granted := range []bool{false, true} {
		t.Run(map[bool]string{true: "controller", false: "viewer"}[granted], func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			viewer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
			if err != nil {
				t.Fatal(err)
			}
			defer viewer.Close()
			_, err = viewer.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
			if err != nil {
				t.Fatal(err)
			}
			channel, err := viewer.CreateDataChannel("input", nil)
			if err != nil {
				t.Fatal(err)
			}
			signals := make(chan map[string]any, 4)
			channel.OnMessage(func(message webrtc.DataChannelMessage) {
				var msg map[string]any
				if json.Unmarshal(message.Data, &msg) == nil {
					signals <- msg
				}
			})
			waiting := make(chan struct{}, 1)
			viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
				if _, _, err := track.ReadRTP(); err == nil {
					waiting <- struct{}{}
				}
			})
			description, err := viewer.CreateOffer(nil)
			if err != nil {
				t.Fatal(err)
			}
			gather := webrtc.GatheringCompletePromise(viewer)
			if err = viewer.SetLocalDescription(description); err != nil {
				t.Fatal(err)
			}
			select {
			case <-gather:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			submitted := make(chan []byte, 2)
			host, answer, err := answerBootOffer(ctx, offer{SDP: viewer.LocalDescription().SDP}, "", granted,
				func() bool { return true }, func(raw []byte) bool { submitted <- append([]byte(nil), raw...); return true })
			if err != nil {
				t.Fatal(err)
			}
			defer host.Close()
			if err = viewer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
				t.Fatal(err)
			}
			select {
			case message := <-signals:
				if (message["canSignIn"] == true) != granted || message["locked"] != true {
					t.Fatalf("wrong sign-in state: %v", message)
				}
			case <-ctx.Done():
				t.Fatal("locked state not delivered")
			}
			select {
			case <-waiting:
			case <-ctx.Done():
				t.Fatal("boot waiting video not delivered")
			}
			if err = channel.SendText(`{"type":"windows-sign-in","password":"example"}`); err != nil {
				t.Fatal(err)
			}
			if !granted {
				select {
				case <-submitted:
					t.Fatal("view-only sign-in went through")
				case <-time.After(150 * time.Millisecond):
				}
				return
			}
			select {
			case raw := <-submitted:
				if string(raw) != string(passwordBytes("example")) {
					t.Fatal("bad password encoding")
				}
			case <-ctx.Done():
				t.Fatal("authorized sign-in not submitted")
			}
		})
	}
}
