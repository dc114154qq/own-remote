package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/transport/v3"
	"github.com/pion/transport/v3/stdnet"
	"github.com/pion/webrtc/v4"
	"golang.org/x/sys/windows"
)

const (
	configRecord byte = 1
	answerRecord byte = 2
	sourceRecord byte = 3
)

type configuration struct {
	AutoSize bool               `json:"autoSize"`
	Adaptive bool               `json:"adaptive"`
	LAN      bool               `json:"lan"`
	AVC      bool               `json:"avc"`
	Servers  []webrtc.ICEServer `json:"servers"`
	Relay    bool               `json:"relay"`
	X        int                `json:"x"`
	Y        int                `json:"y"`
	FPS      int                `json:"fps"`
	Bitrate  int                `json:"bitrate"`
	Height   int                `json:"height"`
}

type sourceUpdate struct {
	configuration
	Prepare bool
}

type notification struct {
	Source uint64 `json:"source,omitempty"`
	Type   string `json:"type"`
	SDP    string `json:"sdp,omitempty"`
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

// A media peer gathers once. The default adapter enumerates all Windows
// addresses again for every interface, including disconnected virtual NICs.
type mediaNetwork struct {
	stdnet.Net
	interfaces []*transport.Interface
}

func (n *mediaNetwork) Interfaces() ([]*transport.Interface, error) {
	return n.interfaces, nil
}

func (n *mediaNetwork) InterfaceByIndex(index int) (*transport.Interface, error) {
	for _, item := range n.interfaces {
		if item.Index == index {
			return item, nil
		}
	}
	return nil, transport.ErrInterfaceNotFound
}

func (n *mediaNetwork) InterfaceByName(name string) (*transport.Interface, error) {
	for _, item := range n.interfaces {
		if item.Name == name {
			return item, nil
		}
	}
	return nil, transport.ErrInterfaceNotFound
}

func snapshotNetwork() (*mediaNetwork, error) {
	devices, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	n := &mediaNetwork{}
	for _, device := range devices {
		n.interfaces = append(n.interfaces, transport.NewInterface(device))
	}
	size := uint32(32 << 10)
	for attempt := 0; attempt < 3 && size > 0 && size <= 16<<20; attempt++ {
		buffer := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buffer[0]))
		err = windows.GetAdaptersAddresses(windows.AF_UNSPEC, windows.GAA_FLAG_INCLUDE_PREFIX, 0, first, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW {
			continue
		}
		if err != nil {
			return nil, err
		}
		for adapter := first; adapter != nil; adapter = adapter.Next {
			index := adapter.IfIndex
			if index == 0 {
				index = adapter.Ipv6IfIndex
			}
			item, err := n.InterfaceByIndex(int(index))
			if err != nil || item.Name != windows.UTF16PtrToString(adapter.FriendlyName) {
				return nil, transport.ErrInterfaceNotFound
			}
			for addr := adapter.FirstUnicastAddress; addr != nil; addr = addr.Next {
				ip := addr.Address.IP()
				if ip == nil {
					continue
				}
				if v4 := ip.To4(); v4 != nil {
					ip = v4
				}
				mask := net.CIDRMask(int(addr.OnLinkPrefixLength), len(ip)*8)
				if mask != nil {
					item.AddAddress(&net.IPNet{IP: append(net.IP(nil), ip...), Mask: mask})
				}
			}
		}
		return n, nil
	}
	return nil, windows.ERROR_BUFFER_OVERFLOW
}

func newPeer(config configuration) (*webrtc.PeerConnection, *webrtc.TrackLocalStaticRTP, *webrtc.RTPSender, error) {
	// The receiver can change fps on this same transceiver.
	const level = "156"
	capability := webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH265, ClockRate: 90000,
		SDPFmtpLine: "level-id=" + level + ";profile-id=2;tier-flag=0;tx-mode=SRST",
		RTCPFeedback: []webrtc.RTCPFeedback{
			{Type: "nack"},
			{Type: "nack", Parameter: "pli"},
		},
	}
	if config.AVC {
		capability.MimeType = webrtc.MimeTypeH264
		capability.SDPFmtpLine = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034"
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
	// Both native viewers exchange numeric candidates over the authenticated
	// data channel. Avoid opening an mDNS responder on each Windows adapter.
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	if network, err := snapshotNetwork(); err == nil {
		settings.SetNet(network)
	}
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

func (config configuration) validSource() bool {
	return config.X >= -65536 && config.X <= 65536 && config.Y >= -65536 && config.Y <= 65536 &&
		config.FPS >= 1 && config.FPS <= 144 && config.Bitrate >= 500000 && config.Bitrate <= 80000000 &&
		(config.Height == 720 || config.Height == 1080 || config.Height == 1440 || config.Height == 2160)
}

func (p *mediaPipe) run() error {
	body, err := p.read(configRecord, 16<<10)
	if err != nil {
		return err
	}
	var config configuration
	if err = json.Unmarshal(body, &config); err != nil || len(config.Servers) > 8 || !config.validSource() {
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
	// Initialize the driver alongside ICE. Capture remains blocked on start.
	capture, err := prepareCapture(ctx, config)
	if err != nil {
		return err
	}
	defer func() { capture.close() }()
	offer, err := peer.CreateOffer(nil)
	if err != nil {
		return err
	}
	// An unreachable secondary STUN server must not hold up an already usable offer.
	usable := make(chan struct{}, 1)
	peer.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if candidate == nil || candidate.Protocol != webrtc.ICEProtocolUDP {
			return
		}
		if (config.Relay && candidate.Typ == webrtc.ICECandidateTypeRelay) ||
			(!config.Relay && (candidate.Typ == webrtc.ICECandidateTypeSrflx ||
				(config.LAN && candidate.Typ == webrtc.ICECandidateTypeHost))) {
			select {
			case usable <- struct{}{}:
			default:
			}
		}
	})
	gathered := webrtc.GatheringCompletePromise(peer)
	if err = peer.SetLocalDescription(offer); err != nil {
		return err
	}
	deadline := time.After(3 * time.Second)
	select {
	case <-gathered:
	case <-usable:
		// Include candidates arriving together from other interfaces.
		select {
		case <-gathered:
		case <-time.After(100 * time.Millisecond):
		case <-deadline:
		}
	case <-deadline:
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
	// Only the local parent can replace a source. Keep ICE, DTLS and the RTP timeline
	// of this authorized session, including sequence numbers across encoder restarts.
	updates := make(chan sourceUpdate)
	go func() {
		defer stop()
		for {
			body, err := p.read(sourceRecord, 1024)
			var next sourceUpdate
			if err != nil || json.Unmarshal(body, &next) != nil || !next.validSource() ||
				next.AVC != config.AVC || next.Relay || len(next.Servers) != 0 {
				return
			}
			select {
			case updates <- next:
			case <-ctx.Done():
				return
			}
		}
	}()
	var keyframe atomic.Bool
	losses := make(chan uint8, 1)
	go readFeedback(sender, &keyframe, losses)
	budget := newRateBudget(config.Bitrate)
	var payloader rtp.Payloader = &codecs.H265Payloader{}
	if config.AVC {
		payloader = &codecs.H264Payloader{}
	}
	packetizer := rtp.NewPacketizer(1180, 102, 0, payloader, rtp.NewRandomSequencer(), 90000)
	var first uint64
	var source uint64
	var pending *hdrCapture
	var target sourceUpdate
	var expires <-chan time.Time
	clearPending := func() {
		if pending != nil {
			pending.close()
			pending = nil
		}
		expires = nil
	}
	defer clearPending()
	for {
		done := make(chan error, 1)
		go func(current *hdrCapture, result chan<- error) {
			result <- current.stream(track, packetizer, &first, &keyframe, &streaming)
		}(capture, done)
	updatesLoop:
		for {
			select {
			case <-ctx.Done():
				if done != nil {
					capture.cancel()
					<-done
				}
				return ctx.Err()
			case <-expires:
				clearPending()
			case loss := <-losses:
				if done != nil && config.Adaptive && capture.nvenc.Load() && budget.observe(loss) {
					adjusted := config
					if config.AutoSize {
						adjusted.Height = budget.height(config.Height)
					}
					if err := capture.configure(adjusted, budget.current, false); err != nil {
						return err
					}
				}
			case err := <-done:
				if !errors.Is(err, errSourceSDR) {
					return err
				}
				capture.close()
				done = nil
				if err := p.notify(notification{Type: "sdr", Source: source}); err != nil {
					return err
				}
			case next := <-updates:
				if !streaming.Load() || !validRoute(transport, config.Relay) {
					return errors.New("video route ended during switch")
				}
				if next.Prepare {
					if done != nil && (!capture.ready.Load() || capture.nvenc.Load()) {
						// Preparation is optional. A suspended SDR source may already have exited.
						_, _ = fmt.Fprintf(capture.commands, "prepare %d %d\n", next.X, next.Y)
						continue
					}
					// The child may initialize its GPU but receives no start command before commit.
					clearPending()
					target = next
					pending, _ = prepareCapture(ctx, next.configuration)
					expires = time.After(10 * time.Second)
					continue
				}
				source++
				if target.X != next.X || target.Y != next.Y || target.Height != next.Height ||
					target.FPS != next.FPS || target.Bitrate != next.Bitrate {
					clearPending()
				}
				budget = newRateBudget(next.Bitrate)
				config.X, config.Y, config.FPS = next.X, next.Y, next.FPS
				config.Height, config.Bitrate, config.Adaptive = next.Height, next.Bitrate, next.Adaptive
				config.AutoSize = next.AutoSize
				if done != nil && capture.nvenc.Load() {
					if err = capture.configure(config, config.Bitrate, true); err == nil {
						clearPending()
						continue
					}
				}
				if done != nil {
					capture.cancel()
					<-done
					capture.close()
				}
				if pending == nil {
					pending, err = prepareCapture(ctx, next.configuration)
					if err != nil {
						return err
					}
				}
				capture, pending, expires = pending, nil, nil
				break updatesLoop
			}
		}
	}
}

// Receiver reports contain loss in units of 1/256. Require sustained loss
// before reducing the budget and several clean reports before probing upward.
type rateBudget struct {
	maximum, current int
	bad, good        int
}

func newRateBudget(limit int) rateBudget {
	return rateBudget{maximum: limit, current: limit}
}

// Only automatic resolution follows the rate budget. Fixed resolution stays pinned.
func (b rateBudget) height(limit int) int {
	switch {
	case b.current*3 <= b.maximum:
		return min(limit, 720)
	case b.current*2 <= b.maximum:
		return min(limit, 1080)
	case b.current*4 <= b.maximum*3:
		return min(limit, 1440)
	default:
		return limit
	}
}

func (b *rateBudget) observe(loss uint8) bool {
	previous := b.current
	switch {
	case loss >= 8:
		b.good = 0
		b.bad++
		if b.bad >= 2 || loss >= 32 {
			b.current = max(min(b.maximum, 1500000), b.current*3/4)
			b.bad = 0
		}
	case loss <= 2:
		b.bad = 0
		b.good++
		if b.good >= 3 {
			b.current = min(b.maximum, b.current+max(500000, b.current/5))
			b.good = 0
		}
	default:
		b.bad, b.good = 0, 0
	}
	return b.current != previous
}

func readFeedback(sender *webrtc.RTPSender, needed *atomic.Bool, losses chan<- uint8) {
	var last time.Time
	for {
		reports, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, report := range reports {
			switch feedback := report.(type) {
			case *rtcp.ReceiverReport:
				for _, sample := range feedback.Reports {
					select {
					case losses <- sample.FractionLost:
					default:
					}
				}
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
	Revision  uint64 `json:"revision"`
	Texture   bool   `json:"mftTexture"`
	NVENC     bool   `json:"nvenc"`
	Code      string `json:"code"`
	Type      string `json:"type"`
	Sequence  uint64 `json:"sequence"`
	Timestamp uint64 `json:"timestampUs"`
	Bytes     int    `json:"bytes"`
	HDR       bool   `json:"hdrDisplay"`
}

var errSourceSDR = errors.New("SDR monitor")

func captureRecord(pipe *bufio.Reader) (captureMessage, error) {
	var message captureMessage
	line, err := pipe.ReadSlice('\n')
	if err == nil {
		err = json.Unmarshal(line, &message)
	}
	if err == nil && message.Type == "error" && message.Code == "source-sdr" {
		return message, errSourceSDR
	}
	return message, err
}

type hdrCapture struct {
	ready    atomic.Bool
	revision atomic.Uint64
	avc      bool
	nvenc    atomic.Bool
	child    *exec.Cmd
	cancel   context.CancelFunc
	commands io.WriteCloser
	output   io.ReadCloser
}

func prepareCapture(ctx context.Context, config configuration) (*hdrCapture, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	binary := filepath.Join(filepath.Dir(executable), "uu-native-capture.exe")
	ctx, cancel := context.WithCancel(ctx)
	mode := "--hdr-hevc"
	if config.AVC {
		mode = "--sdr-h264"
	}
	child := exec.CommandContext(ctx, binary, "--parent", strconv.Itoa(os.Getpid()),
		"--monitor-x", strconv.Itoa(config.X), "--monitor-y", strconv.Itoa(config.Y),
		"--max-fps", strconv.Itoa(config.FPS), mode, strconv.Itoa(config.Bitrate),
		"--hdr-height", strconv.Itoa(config.Height), "--wait-start")
	child.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	commands, err := child.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	output, err := child.StdoutPipe()
	if err != nil {
		cancel()
		commands.Close()
		return nil, err
	}
	if err = child.Start(); err != nil {
		cancel()
		commands.Close()
		output.Close()
		return nil, err
	}
	return &hdrCapture{avc: config.AVC, child: child, cancel: cancel, commands: commands, output: output}, nil
}

func (c *hdrCapture) configure(config configuration, bitrate int, commit bool) error {
	if commit {
		c.revision.Add(1)
	}
	_, err := fmt.Fprintf(c.commands, "encode %d %d %d %d %d %d\n",
		config.X, config.Y, config.Height, config.FPS, bitrate, c.revision.Load())
	return err
}

func (c *hdrCapture) close() {
	if c.child.ProcessState != nil {
		return
	}
	c.cancel()
	_ = c.child.Wait()
}

func (c *hdrCapture) stream(track *webrtc.TrackLocalStaticRTP, packetizer rtp.Packetizer, first *uint64,
	keyframe, streaming *atomic.Bool) error {
	// A prewarmed SDR source may already have exited with a diagnostic on stdout.
	_, startErr := io.WriteString(c.commands, "start\n")
	// The worker is isolated so a stalled driver cannot leave a frozen video
	// track alive indefinitely. Even a static desktop emits a frame every 500ms.
	watchdog := time.AfterFunc(8*time.Second, c.cancel)
	defer watchdog.Stop()
	pipe := bufio.NewReaderSize(c.output, 2048)
	ready, err := captureRecord(pipe)
	if err != nil {
		return err
	}
	if startErr != nil || ready.Type != "ready" || (!c.avc && !ready.HDR) || (c.avc && !ready.NVENC && !ready.Texture) {
		return errors.New("HDR capture unavailable")
	}
	c.nvenc.Store(ready.NVENC)
	c.ready.Store(true)
	format := "hevc"
	if c.avc {
		format = "h264"
	}
	var previous, sequence uint64
	var sample []byte
	for streaming.Load() {
		record, err := captureRecord(pipe)
		if err != nil {
			return err
		}
		timestamp := record.Timestamp
		if record.Type != format || record.Bytes <= 0 || record.Bytes > 4<<20 ||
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
		// Release the encoder slot as soon as the access unit is owned here.
		// GPU capture can overlap packetization without queuing raw frames.
		if _, err = io.WriteString(c.commands, "ack 0 "+strconv.FormatUint(sequence, 10)+"\n"); err != nil {
			return err
		}
		if record.Revision != c.revision.Load() {
			continue
		}
		watchdog.Reset(4 * time.Second)
		previous = timestamp
		if *first == 0 {
			*first = timestamp
		}
		rtpTime := uint32((timestamp - *first) * 9 / 100)
		packets := packetizer.Packetize(sample, 0)
		for _, packet := range packets {
			if !streaming.Load() {
				return errors.New("HDR route ended")
			}
			if record.Revision != c.revision.Load() {
				break
			}
			packet.Timestamp += rtpTime
			if err = track.WriteRTP(packet); err != nil {
				return err
			}
		}
		if keyframe.Swap(false) {
			if _, err = io.WriteString(c.commands, "keyframe\n"); err != nil {
				return err
			}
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
