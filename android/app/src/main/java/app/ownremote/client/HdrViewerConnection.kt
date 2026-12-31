package app.ownremote.client

import android.os.Handler
import android.os.SystemClock
import android.view.Surface
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStats
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.VideoCodecInfo
import org.webrtc.VideoDecoder
import org.webrtc.VideoDecoderFactory
import org.webrtc.VideoSink
import org.webrtc.VideoTrack
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

internal class HdrViewerConnection(
    origin: String,
    relay: PeerConnection.IceServer?,
    private val decoderName: String,
    private val avc: Boolean,
    private val hostPair: Boolean,
    private val surface: Surface,
    private val main: Handler,
    private val onAnswer: (String) -> Boolean,
    private val onPresentation: (Int, Int) -> Unit,
    private val onFailure: () -> Unit,
) {
    @Volatile private var routeVerified = false
    @Volatile private var closed = false
    private var answerSet = false
    private var answerSent = false
    private var video: VideoTrack? = null
    private val renderStarted = AtomicBoolean()
    private val presentationRate = PresentedFrameRate()
    @Volatile private var dimensions = 0L

    fun framesPerSecond(now: Long) = presentationRate.framesPerSecond(now)
    @Volatile private var lastPresentation = 0L
    @Volatile private var paused = false
    private val sourceGeneration = AtomicInteger()
    private val activateDecoder = VideoSink { }
    private val isRelayed = relay != null
    private val preparedDecoder = java.util.concurrent.atomic.AtomicReference<HdrSurfaceDecoder?>()
    private fun newDecoder() = HdrSurfaceDecoder(decoderName, avc, surface, { routeVerified && !closed && !paused }, sourceGeneration, { w, h, generation ->
        if (paused || generation != sourceGeneration.get()) return@HdrSurfaceDecoder
        lastPresentation = SystemClock.elapsedRealtime()
        presentationRate.onFrame(lastPresentation)
        val size = (w.toLong() shl 32) or h.toLong()
        if (renderStarted.compareAndSet(false, true) || dimensions != size) {
            dimensions = size
            main.post {
                if (!closed && !paused && routeVerified && generation == sourceGeneration.get()) onPresentation(w, h)
                else renderStarted.set(false)
            }
        }
    }, { main.post { fail() } })
    private val factory = PeerConnectionFactory.builder().setVideoDecoderFactory(object : VideoDecoderFactory {
        override fun getSupportedCodecs(): Array<VideoCodecInfo> = arrayOf(if (avc) highAvc else main10)

        override fun createDecoder(info: VideoCodecInfo): VideoDecoder? =
            if (!closed && (if (avc) info.name.equals("H264", true)
                else info.name.equals("H265", true) && info.params["profile-id"] == "2")) {
                preparedDecoder.getAndSet(null) ?: newDecoder()
            } else null
    }).createPeerConnectionFactory()
    private val peer = factory.createPeerConnection(directPeerConfiguration(origin, relay).apply {
        continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
    }, Observer())
    private val finishGathering = Runnable { sendAnswer() }
    private val earlyAnswer = Runnable {
        // Keep the normal timeout if the usable candidate is not yet in the local SDP.
        val sdp = peer?.localDescription?.description ?: return@Runnable
        if (sdp.lineSequence().any { it.startsWith("a=candidate:") && usableCandidate(it.substring(2)) }) {
            sendAnswer()
        }
    }

    private fun usableCandidate(line: String): Boolean = if (isRelayed) {
        isRelayUdpCandidate(line)
    } else {
        isDirectUdpCandidate(line) && !isUnusableIceCandidate(line) &&
            (line.contains(" typ srflx ") || (hostPair && line.contains(" typ host ")))
    }

    private val startupTimeout = Runnable { fail() }
    private val verifyRoute = object : Runnable {
        override fun run() {
            if (closed) return
            if (!paused && renderStarted.get() && SystemClock.elapsedRealtime() - lastPresentation > 5_000L) {
                fail()
                return
            }
            peer?.getStats { report -> main.post { if (!closed) verifySelectedPath(report.statsMap) } }
            main.postDelayed(this, if (routeVerified) 1_000 else 100)
        }
    }

    fun start(sdp: String, width: Int, height: Int) {
        if (peer == null || !validOffer(sdp)) {
            fail()
            return
        }
        if (validHdrFrameSize(width, height)) {
            val decoder = newDecoder()
            preparedDecoder.set(decoder)
            decoder.prepare(width, height)
        }
        main.postDelayed(startupTimeout, 12_000)
        peer.setRemoteDescription(object : SdpCallbacks() {
            override fun onSetSuccess() = post {
                peer.createAnswer(object : SdpCallbacks() {
                    override fun onCreateSuccess(description: SessionDescription) = post {
                        peer.setLocalDescription(object : SdpCallbacks() {
                            override fun onSetSuccess() = post {
                                answerSet = true
                                if (peer.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE) sendAnswer()
                                else main.postDelayed(finishGathering, 2_000)
                            }
                        }, description)
                    }
                }, MediaConstraints())
            }
        }, SessionDescription(SessionDescription.Type.OFFER, directUdpSdp(sdp, isRelayed)))
    }

    fun switchingSource() {
        sourceGeneration.incrementAndGet()
        renderStarted.set(false)
        paused = false
    }

    fun pauseOnSdr() {
        paused = true
        renderStarted.set(false)
        preparedDecoder.getAndSet(null)?.release()
        rendered()
    }

    fun rendered() {
        main.removeCallbacks(startupTimeout)
    }

    private fun validOffer(sdp: String): Boolean {
        if (sdp.length !in 1..96_000) return false
        val lines = sdp.lineSequence().map(String::trim).toList()
        val media = lines.filter { it.startsWith("m=") }
        if (media.size != 1 || !media.single().startsWith("m=video ")) return false
        if (avc) return lines.any { it.startsWith("a=rtpmap:") && it.endsWith(" H264/90000", ignoreCase = true) } &&
            lines.any { it.startsWith("a=fmtp:") && it.contains("profile-level-id=640034") && it.contains("packetization-mode=1") }
        return lines.any { it.startsWith("a=rtpmap:") && it.endsWith(" H265/90000", ignoreCase = true) } &&
            lines.any { it.startsWith("a=fmtp:") && it.substringAfter(' ').split(';').any { p -> p.trim() == "profile-id=2" } }
    }

    private fun sendAnswer() {
        if (closed || !answerSet || answerSent) return
        val description = peer?.localDescription?.description ?: return fail()
        val sdp = directUdpSdp(description, isRelayed)
        if (!sdp.lineSequence().any { it.startsWith("a=candidate:") } || !onAnswer(sdp)) return fail()
        answerSent = true
        main.removeCallbacks(earlyAnswer)
        main.removeCallbacks(finishGathering)
        main.post(verifyRoute)
    }

    private fun verifySelectedPath(values: Map<String, RTCStats>) {
        val selected = values.values.filter { it.type == "transport" }.map {
            val pair = values[it.members["selectedCandidatePairId"] as? String]
                ?.takeIf { it.type == "candidate-pair" && it.members["state"] == "succeeded" }
            toRoute(values[pair?.members?.get("localCandidateId") as? String]) to
                toRoute(values[pair?.members?.get("remoteCandidateId") as? String])
        }
        when (verifyDirectPath(selected, isRelayed)) {
            DirectPathVerification.REJECTED -> fail()
            DirectPathVerification.PENDING -> routeVerified = false
            DirectPathVerification.VERIFIED -> routeVerified = true
        }
    }

    private fun toRoute(stats: RTCStats?): CandidateRoute? = stats?.members?.let {
        CandidateRoute(it["candidateType"] as? String, it["protocol"] as? String, it["relayProtocol"] as? String)
    }

    private fun fail() {
        if (closed) return
        close()
        onFailure()
    }

    fun close() {
        if (closed) return
        closed = true
        routeVerified = false
        main.removeCallbacks(earlyAnswer)
        main.removeCallbacks(finishGathering)
        main.removeCallbacks(verifyRoute)
        main.removeCallbacks(startupTimeout)
        video?.removeSink(activateDecoder)
        preparedDecoder.getAndSet(null)?.release()
        peer?.dispose()
        factory.dispose()
    }

    private fun post(action: () -> Unit) {
        main.post { if (!closed) action() }
    }

    private open inner class SdpCallbacks : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String) = post { fail() }
        override fun onSetFailure(error: String) = post { fail() }
    }

    private inner class Observer : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceCandidate(candidate: IceCandidate) {
            if (usableCandidate(candidate.sdp)) post {
                if (!answerSent) main.postDelayed(earlyAnswer, 100)
            }
        }
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onDataChannel(channel: DataChannel) = Unit
        override fun onRenegotiationNeeded() = Unit
        override fun onTrack(transceiver: RtpTransceiver) = attach(transceiver.receiver)
        override fun onAddTrack(receiver: RtpReceiver, mediaStreams: Array<out MediaStream>) = attach(receiver)

        private fun attach(receiver: RtpReceiver) {
            val track = receiver.track() as? VideoTrack ?: return
            post {
                if (video !== track) {
                    video?.removeSink(activateDecoder)
                    video = track
                    track.addSink(activateDecoder)
                }
            }
        }

        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) post { sendAnswer() }
        }

        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            if (state == PeerConnection.IceConnectionState.FAILED ||
                state == PeerConnection.IceConnectionState.DISCONNECTED) post { fail() }
        }
    }

    companion object {
        private val highAvc = VideoCodecInfo("H264", mapOf("profile-level-id" to "640034",
            "level-asymmetry-allowed" to "1", "packetization-mode" to "1"), emptyList())
        private val main10 = VideoCodecInfo("H265", mapOf("profile-id" to "2", "level-id" to "156",
            "tier-flag" to "0", "tx-mode" to "SRST"), emptyList())
    }
}
