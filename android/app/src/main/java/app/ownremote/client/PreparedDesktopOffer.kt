package app.ownremote.client

import android.os.Handler
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.CandidatePairChangeEvent
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

internal data class DesktopOfferTarget(val origin: String, val peer: String, val silent: Boolean)

internal fun directPeerConfiguration(origin: String, relay: PeerConnection.IceServer? = null) = PeerConnection.RTCConfiguration(
    if (relay == null) stunUrls(origin).map { PeerConnection.IceServer.builder(it).createIceServer() } else listOf(relay),
).apply {
    sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
    bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
    rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
    tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED
    if (relay != null) iceTransportsType = PeerConnection.IceTransportsType.RELAY
    continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
    audioJitterBufferFastAccelerate = true
}

internal fun PeerConnection.createDesktopInput(silent: Boolean): DataChannel {
    val receiveOnly = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY)
    addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, receiveOnly)
    if (!silent) addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, receiveOnly)
    return createDataChannel("input", DataChannel.Init()) ?: error("无法创建远程输入通道")
}

internal data class DeviceLogin(val id: String, val challenge: String, val fingerprints: Set<String>)

/** A signed data-only session. Media transceivers are added only after an explicit tap. */
internal class PreparedDesktopOffer private constructor(
    val target: DesktopOfferTarget,
    private val events: DeferredPeerObserver,
    private val connection: PeerConnection,
    private val channel: DataChannel,
    private val main: Handler,
    private val signaling: Signaling,
    private val localId: String,
    private val failed: (PreparedDesktopOffer) -> Unit,
) {
    val id = randomId(16)
    private var login: DeviceLogin? = null
    private var sent = false
    private var applying = false
    private var confirmed = false
    private var detached = false
    private val started = SystemClock.elapsedRealtime()
    private val incoming = mutableListOf<IceCandidate>()
    private val outgoing = mutableListOf<JSONObject>()
    private val timeout = Runnable { if (!detached) failed(this) }

    private fun post(action: () -> Unit) {
        main.post {
            if (!detached) runCatching(action).onFailure { failed(this) }
        }
    }

    private open inner class Callbacks : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String) = post { failed(this@PreparedDesktopOffer) }
        override fun onSetFailure(error: String) = post { failed(this@PreparedDesktopOffer) }
    }

    private fun start(hdrQuality: JSONObject?, maxHeight: Int?) {
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = post {
                if (channel.state() == DataChannel.State.CLOSED) failed(this@PreparedDesktopOffer)
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (buffer.binary || buffer.data.remaining() != 5) return
                val text = String(ByteArray(5).also { buffer.data.get(it) }, Charsets.UTF_8)
                if (text == "ready") post {
                    if (confirmed) return@post
                    confirmed = true
                    main.removeCallbacks(timeout)
                    main.postDelayed(timeout, (50_000L - (SystemClock.elapsedRealtime() - started)).coerceAtLeast(0))
                }
            }
        })
        events.candidate = { candidate -> post {
            if (isDirectUdpCandidate(candidate.sdp) && !isUnusableIceCandidate(candidate.sdp)) {
                val body = JSONObject().put("candidate", JSONObject().put("candidate", candidate.sdp)
                    .put("sdpMid", candidate.sdpMid).put("sdpMLineIndex", candidate.sdpMLineIndex))
                if (sent) check(signaling.relay(target.peer, "candidate", id, body))
                else if (outgoing.size < 64) outgoing.add(body)
            }
        } }
        main.postDelayed(timeout, 8_000)
        connection.createOffer(object : Callbacks() {
            override fun onCreateSuccess(description: SessionDescription) = post {
                val sdp = directUdpSdp(description.description)
                require(AnswerBinding.hasFileOnlyMedia(sdp) && AnswerBinding.fingerprints(sdp).size == 1)
                connection.setLocalDescription(object : Callbacks() {
                    override fun onSetSuccess() = post {
                        val body = JSONObject().put("sdp", sdp).put("permissions", JSONArray())
                            .put("issuedAt", System.currentTimeMillis()).put("directOnly", true).put("deviceLogin", true)
                        if (hdrQuality != null && maxHeight != null) {
                            body.put("prepareHdr", hdrQuality).put("maxHeight", maxHeight)
                            if (!hdrQuality.optBoolean("hdr")) body.put("prepareAvc", true)
                        }
                        check(signaling.relay(target.peer, "offer", id, body))
                        sent = true
                        outgoing.forEach { check(signaling.relay(target.peer, "candidate", id, it)) }
                        outgoing.clear()
                    }
                }, SessionDescription(SessionDescription.Type.OFFER, sdp))
            }
        }, MediaConstraints())
    }

    fun receive(from: String, message: JSONObject) {
        if (detached || !sent || from != target.peer || message.optString("session") != id) return
        val kind = message.optString("kind")
        val body = message.optString("body")
        if (body.length > 32768 || !DeviceIdentity.verify(from, signalText(from, localId, kind, id, body),
                message.optString("signature"))) return
        runCatching {
            val payload = JSONObject(fromBase64(body, 24576).toString(Charsets.UTF_8))
            when (kind) {
                "close" -> {
                    sent = false
                    failed(this)
                }
                "answer" -> if (!applying) acceptAnswer(payload)
                "candidate" -> {
                    val item = payload.getJSONObject("candidate")
                    val line = item.getString("candidate")
                    if (line.length <= 2048 && isDirectUdpCandidate(line) && !isUnusableIceCandidate(line)) {
                        val candidate = IceCandidate(item.optString("sdpMid", "0"), 0, line)
                        if (login != null) connection.addIceCandidate(candidate)
                        else if (incoming.size < 64) incoming.add(candidate)
                    }
                }
            }
            Unit
        }.onFailure { failed(this) }
    }

    private fun acceptAnswer(payload: JSONObject) {
        require(payload.opt("deviceLogin") == true && payload.opt("directOnly") == true)
        require(payload.getLong("issuedAt") - System.currentTimeMillis() in -65000L..60000L)
        val challenge = payload.getString("challenge")
        require(fromBase64(challenge, 16).size == 16)
        val sdp = directUdpSdp(payload.getString("sdp"))
        val pins = AnswerBinding.fingerprints(sdp)
        require(AnswerBinding.hasFileOnlyMedia(sdp) && pins.size == 1)
        applying = true
        connection.setRemoteDescription(object : Callbacks() {
            override fun onSetSuccess() = post {
                login = DeviceLogin(id, challenge, pins)
                incoming.forEach { connection.addIceCandidate(it) }
                incoming.clear()
            }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    fun connected(): Boolean = !detached && confirmed && login != null && channel.state() == DataChannel.State.OPEN &&
        connection.connectionState() == PeerConnection.PeerConnectionState.CONNECTED

    fun available(): Boolean = connected() && SystemClock.elapsedRealtime() - started < 50_000

    fun bind(observer: PeerConnection.Observer): PeerConnection {
        check(!detached && confirmed && login != null)
        detached = true
        main.removeCallbacks(timeout)
        events.candidate = null
        events.delegate = observer
        channel.unregisterObserver()
        channel.dispose()
        return connection
    }

    fun credentials() = checkNotNull(login)

    fun discard(notify: Boolean = true) {
        if (detached) return
        detached = true
        main.removeCallbacks(timeout)
        events.candidate = null
        if (notify && sent && signaling.ready) runCatching { signaling.relay(target.peer, "close", id, JSONObject()) }
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
        connection.close()
        connection.dispose()
    }

    companion object {
        fun create(factory: PeerConnectionFactory, main: Handler, target: DesktopOfferTarget,
                   signaling: Signaling, identity: DeviceIdentity, decoder: () -> String?,
                   failed: (PreparedDesktopOffer) -> Unit): PreparedDesktopOffer {
            val events = DeferredPeerObserver()
            val config = directPeerConfiguration(target.origin).apply { iceCandidatePoolSize = 1 }
            val connection = checkNotNull(factory.createPeerConnection(config, events))
            val channel = connection.createDataChannel("login-v1", DataChannel.Init())
            if (channel == null) {
                connection.dispose()
                error("Cannot open device login channel")
            }
            val prepared = PreparedDesktopOffer(target, events, connection, channel, main, signaling, identity.id, failed)
            try {
                val quality = identity.savedQuality(target.origin, target.peer)
                val height = when {
                    quality.hdr && !quality.chroma444 -> decoder()?.let { main10HdrMaxHeight(it, quality) }
                    !quality.hdr -> avcLimit(quality)
                    else -> null
                }
                prepared.start(quality.startupRequest(allowHdr = true) ?: quality.encodingLimits(), height)
            } catch (error: Exception) {
                prepared.discard()
                throw error
            }
            return prepared
        }
    }
}

private class DeferredPeerObserver : PeerConnection.Observer {
    @Volatile var candidate: ((IceCandidate) -> Unit)? = null
    @Volatile var delegate: PeerConnection.Observer? = null

    override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
    override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
    override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
    override fun onAddStream(stream: MediaStream) = Unit
    override fun onRemoveStream(stream: MediaStream) = Unit
    override fun onRenegotiationNeeded() = Unit
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) { delegate?.onIceConnectionChange(state) }
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) { delegate?.onIceGatheringChange(state) }
    override fun onIceCandidate(candidate: IceCandidate) { delegate?.onIceCandidate(candidate) ?: this.candidate?.invoke(candidate) }
    override fun onSelectedCandidatePairChanged(event: CandidatePairChangeEvent) { delegate?.onSelectedCandidatePairChanged(event) }
    override fun onDataChannel(channel: DataChannel) {
        val active = delegate
        if (active != null) active.onDataChannel(channel)
        else {
            channel.close()
            channel.dispose()
        }
    }
    override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) { delegate?.onAddTrack(receiver, streams) }
    override fun onTrack(transceiver: RtpTransceiver) { delegate?.onTrack(transceiver) }
}
