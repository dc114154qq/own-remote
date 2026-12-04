package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
)

const (
	configRecord byte = 1
	answerRecord byte = 2
)

type configuration struct {
	Servers []webrtc.ICEServer `json:"servers"`
	Relay   bool               `json:"relay"`
	X       int                `json:"x"`
	Y       int                `json:"y"`
	FPS     int                `json:"fps"`
	Bitrate int                `json:"bitrate"`
	Height  int                `json:"height"`
}

type notification struct {
	Type string `json:"type"`
	SDP  string `json:"sdp,omitempty"`
}

type mediaPipe struct {
	input  *bufio.Reader
	output *json.Encoder
	lock   sync.Mutex
}

func (p *mediaPipe) notify(message notification) error {
	p.lock.Lock()
	defer p.lock.Unlock()
	return p.output.Encode(message)
}

func (p *mediaPipe) read(record byte, maximum uint32) ([]byte, error) {
	var header [5]byte
	if _, err := io.ReadFull(p.input, header[:]); err != nil {
		return nil, err
	}
	length := binary.BigEndian.Uint32(header[1:])
	if header[0] != record || length == 0 || length > maximum {
		return nil, errors.New("invalid HDR pipe record")
	}
	body := make([]byte, length)
	_, err := io.ReadFull(p.input, body)
	return body, err
}

func newPeer(config configuration) (*webrtc.PeerConnection, *webrtc.TrackLocalStaticRTP, *webrtc.RTPSender, error) {
	level := "123"
	if config.Height > 1080 || config.Bitrate > 20_000_000 {
		level = "153"
	}
	capability := webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH265, ClockRate: 90000,
		SDPFmtpLine: "level-id=" + level + ";profile-id=2;tier-flag=0;tx-mode=SRST",
		RTCPFeedback: []webrtc.RTCPFeedback{
			{Type: "nack"},
			{Type: "nack", Parameter: "pli"},
		},
	}
	engine := &webrtc.MediaEngine{}
	registry := &interceptor.Registry{}
	if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: capability, PayloadType: 102},
		webrtc.RTPCodecTypeVideo); err != nil {
		return nil, nil, nil, err
	}
	if err := webrtc.RegisterDefaultInterceptors(engine, registry); err != nil {
		return nil, nil, nil, err
	}
	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	settings.SetICETimeouts(2*time.Second, 3*time.Second, 500*time.Millisecond)
	api := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithInterceptorRegistry(registry),
		webrtc.WithSettingEngine(settings))
	policy := webrtc.ICETransportPolicyAll
	if config.Relay {
		policy = webrtc.ICETransportPolicyRelay
	}
	peer, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: config.Servers, ICETransportPolicy: policy})
	if err != nil {
		return nil, nil, nil, err
	}
	track, err := webrtc.NewTrackLocalStaticRTP(capability, "hdr-display", "desktop")
	if err == nil {
		var sender *webrtc.RTPSender
		sender, err = peer.AddTrack(track)
		if err == nil {
			return peer, track, sender, nil
		}
	}
	peer.Close()
	return nil, nil, nil, err
}

func validRoute(transport *webrtc.ICETransport, relay bool) bool {
	pair, err := transport.GetSelectedCandidatePair()
	if err != nil || pair == nil || pair.Local == nil || pair.Remote == nil ||
		pair.Local.Protocol != webrtc.ICEProtocolUDP || pair.Remote.Protocol != webrtc.ICEProtocolUDP {
		return false
	}
	localRelay := pair.Local.Typ == webrtc.ICECandidateTypeRelay
	remoteRelay := pair.Remote.Typ == webrtc.ICECandidateTypeRelay
	if relay {
		return localRelay && remoteRelay
	}
	return !localRelay && !remoteRelay
}

func (p *mediaPipe) run() error {
	body, err := p.read(configRecord, 16<<10)
	if err != nil {
		return err
	}
	var config configuration
	if err = json.Unmarshal(body, &config); err != nil || len(config.Servers) > 8 ||
		config.X < -65536 || config.X > 65536 || config.Y < -65536 || config.Y > 65536 ||
		config.FPS < 1 || config.FPS > 60 || config.Bitrate < 500000 || config.Bitrate > 80000000 ||
		(config.Height != 720 && config.Height != 1080 && config.Height != 1440 && config.Height != 2160) {
		return errors.New("invalid HDR ICE configuration")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer, track, sender, err := newPeer(config)
	if err != nil {
		return err
	}
	defer peer.Close()

	var streaming atomic.Bool
	connected := make(chan struct{}, 1)
	disconnected := make(chan struct{}, 1)
	transport := sender.Transport().ICETransport()
	stop := func() {
		streaming.Store(false)
		cancel()
		select {
		case disconnected <- struct{}{}:
		default:
		}
	}
	transport.OnSelectedCandidatePairChange(func(_ *webrtc.ICECandidatePair) {
		if streaming.Load() && !validRoute(transport, config.Relay) {
			stop()
			_ = p.notify(notification{Type: "disconnected"})
		}
	})
	peer.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateConnected:
			select {
			case connected <- struct{}{}:
			default:
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateDisconnected:
			stop()
			_ = p.notify(notification{Type: "disconnected"})
		}
	})
	offer, err := peer.CreateOffer(nil)
	if err != nil {
		return err
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err = peer.SetLocalDescription(offer); err != nil {
		return err
	}
	select {
	case <-gathered:
	case <-time.After(3 * time.Second):
	}
	if err = p.notify(notification{Type: "offer", SDP: peer.LocalDescription().SDP}); err != nil {
		return err
	}
	answer, err := p.read(answerRecord, 96<<10)
	if err != nil {
		return err
	}
	if err = peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: string(answer)}); err != nil {
		return err
	}
	select {
	case <-connected:
	case <-disconnected:
		return errors.New("HDR path ended during negotiation")
	case <-time.After(6 * time.Second):
		return errors.New("HDR path timed out")
	}
	if !validRoute(transport, config.Relay) {
		return errors.New("unapproved HDR path")
	}
	streaming.Store(true)
	if err = p.notify(notification{Type: "connected"}); err != nil {
		return err
	}
	go func() {
		// After the answer, the parent holds this pipe open for the authorized session.
		_, _ = p.input.ReadByte()
		streaming.Store(false)
		cancel()
	}()
	return captureVideo(ctx, config, track, sender, &streaming)
}

func requestKeyframes(sender *webrtc.RTPSender, needed *atomic.Bool) {
	var last time.Time
	for {
		reports, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, report := range reports {
			switch report.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				if time.Since(last) >= 300*time.Millisecond {
					last = time.Now()
					needed.Store(true)
				}
			}
		}
	}
}

type captureMessage struct {
	Type      string `json:"type"`
	Sequence  uint64 `json:"sequence"`
	Timestamp uint64 `json:"timestampUs"`
	Bytes     int    `json:"bytes"`
	HDR       bool   `json:"hdrDisplay"`
}

func captureRecord(pipe *bufio.Reader) (captureMessage, error) {
	var message captureMessage
	line, err := pipe.ReadSlice('\n')
	if err == nil {
		err = json.Unmarshal(line, &message)
	}
	return message, err
}

func captureVideo(ctx context.Context, config configuration, track *webrtc.TrackLocalStaticRTP,
	sender *webrtc.RTPSender, streaming *atomic.Bool) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	binary := filepath.Join(filepath.Dir(executable), "uu-native-capture.exe")
	ctx, cancel := context.WithCancel(ctx)
	child := exec.CommandContext(ctx, binary, "--parent", strconv.Itoa(os.Getpid()),
		"--monitor-x", strconv.Itoa(config.X), "--monitor-y", strconv.Itoa(config.Y),
		"--max-fps", strconv.Itoa(config.FPS), "--hdr-hevc", strconv.Itoa(config.Bitrate),
		"--hdr-height", strconv.Itoa(config.Height))
	child.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	commands, err := child.StdinPipe()
	if err != nil {
		cancel()
		return err
	}
	output, err := child.StdoutPipe()
	if err != nil {
		cancel()
		commands.Close()
		return err
	}
	if err = child.Start(); err != nil {
		cancel()
		commands.Close()
		output.Close()
		return err
	}
	defer func() {
		cancel()
		_ = child.Wait()
	}()
	pipe := bufio.NewReaderSize(output, 2048)
	ready, err := captureRecord(pipe)
	if err != nil || ready.Type != "ready" || !ready.HDR {
		return errors.New("HDR capture unavailable")
	}
	var keyframe atomic.Bool
	go requestKeyframes(sender, &keyframe)
	packetizer := rtp.NewPacketizer(1180, 102, 0, &codecs.H265Payloader{}, rtp.NewRandomSequencer(), 90000)
	var first, previous, sequence uint64
	var sample []byte
	for streaming.Load() {
		record, err := captureRecord(pipe)
		if err != nil {
			return err
		}
		timestamp := record.Timestamp
		if record.Type != "hevc" || record.Bytes <= 0 || record.Bytes > 4<<20 ||
			record.Sequence != sequence+1 || timestamp <= previous || timestamp > (1<<53)-1 {
			return errors.New("invalid HDR capture frame")
		}
		sequence = record.Sequence
		if cap(sample) < record.Bytes {
			sample = make([]byte, record.Bytes)
		}
		sample = sample[:record.Bytes]
		if _, err = io.ReadFull(pipe, sample); err != nil {
			return err
		}
		previous = timestamp
		if first == 0 {
			first = timestamp
		}
		rtpTime := uint32((timestamp - first) * 9 / 100)
		packets := packetizer.Packetize(sample, 0)
		for _, packet := range packets {
			if !streaming.Load() {
				return errors.New("HDR route ended")
			}
			packet.Timestamp += rtpTime
			if err = track.WriteRTP(packet); err != nil {
				return err
			}
		}
		if keyframe.Swap(false) {
			if _, err = io.WriteString(commands, "keyframe\n"); err != nil {
				return err
			}
		}
		if _, err = io.WriteString(commands, "ack 0 "+strconv.FormatUint(sequence, 10)+"\n"); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	pipe := &mediaPipe{input: bufio.NewReader(os.Stdin), output: json.NewEncoder(os.Stdout)}
	if err := pipe.run(); err != nil && !errors.Is(err, io.EOF) {
		_ = pipe.notify(notification{Type: "failed"})
		os.Exit(1)
	}
}
