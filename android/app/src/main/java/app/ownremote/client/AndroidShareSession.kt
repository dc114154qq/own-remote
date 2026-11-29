package app.ownremote.client

import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStats
import org.webrtc.RtpParameters
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicInteger

internal class AndroidShareSession(
    private val context: Context,
    private val signaling: Signaling,
    private val origin: String,
    private val offer: AndroidShareOffer,
    private val factory: PeerConnectionFactory,
    private val eglContext: EglBase.Context,
    private val accepted: () -> Unit,
    private val changed: (String) -> Unit,
    private val ended: (String) -> Unit,
) {
    val id get() = offer.id
    val peer get() = offer.peer
    private val main = Handler(Looper.getMainLooper())
    private val ink = AndroidScreenInk(context, ::sendInput)
    private val pendingInput = AtomicInteger()
    private val outgoing = ArrayList<JSONObject>()
    private val incoming = ArrayList<IceCandidate>()
    private var closed = false
    private var screenSource: VideoSource? = null
    private var screenTrack: VideoTrack? = null
    private var sender: RtpSender? = null
    private var texture: SurfaceTextureHelper? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var control: DataChannel? = null
    private var audioChannel: DataChannel? = null
    private var audioSender: AndroidShareAudioSender? = null
    private var connection: PeerConnection? = null
    private var remoteSet = false
    private var answered = false
    private var verified = false
    private var displayed = false
    private var lastPing = 0L
    private var lastQuality = 0L
    private var width = 0
    private var height = 0
    private val maximumTime = Runnable { close("本次屏幕共享已到时") }
    private val routeTimeout = Runnable { close("未能建立 UDP P2P 屏幕共享") }
    private val stats = object : Runnable {
        override fun run() {
            if (closed) return
            connection?.getStats { report -> post { observeRoute(report.statsMap) } }
            main.postDelayed(this, 650)
        }
    }

    fun start(data: Intent, screenWidth: Int, screenHeight: Int, shareAudio: Boolean, proof: String?) {
        if (closed) return
        try {
            val config = PeerConnection.RTCConfiguration(stunUrls(origin).map { PeerConnection.IceServer.builder(it).createIceServer() }).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
                rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
                tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            }
            val pc = checkNotNull(factory.createPeerConnection(config, Observer()))
            connection = pc
            val audio = shareAudio && offer.wantsPlaybackAudio && Build.VERSION.SDK_INT >= 29
            val source = factory.createVideoSource(true)
            screenSource = source
            val video = factory.createVideoTrack("android-share-screen", source)
            video.setEnabled(false)
            screenTrack = video
            val helper = checkNotNull(SurfaceTextureHelper.create("android-share-screen", eglContext))
            texture = helper
            val projection = ScreenCapturerAndroid(data, object : MediaProjection.Callback() {
                override fun onStop() { post { close("Android 已停止屏幕共享") } }
                override fun onCapturedContentResize(width: Int, height: Int) {
                    post { resize(width, height) }
                }
            })
            capturer = projection
            projection.initialize(helper, context, source.capturerObserver)
            val (captureWidth, captureHeight) = shareCaptureSize(screenWidth, screenHeight)
            width = captureWidth
            height = captureHeight
            projection.startCapture(width, height, 30)
            source.adaptOutputFormat(width, height, 30)
            if (audio) {
                val media = checkNotNull(projection.mediaProjection)
                val channel = checkNotNull(pc.createDataChannel(androidShareAudioLabel, DataChannel.Init().apply {
                    ordered = false
                    maxRetransmits = 0
                }))
                audioChannel = channel
                audioSender = AndroidShareAudioSender(channel, media) {
                    if (!closed) changed("正在共享屏幕 · 此设备无法捕获应用声音")
                }.also { it.start() }
            }
            pc.setRemoteDescription(object : SdpCallbacks() {
                override fun onSetSuccess() = post {
                    remoteSet = true
                    incoming.forEach(pc::addIceCandidate)
                    incoming.clear()
                    val sections = pc.transceivers
                    val primary = sections.firstOrNull { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO }
                    checkNotNull(primary)
                    for (item in sections) {
                        check(item.setDirection(if (item == primary) RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
                            else RtpTransceiver.RtpTransceiverDirection.INACTIVE))
                    }
                    sender = primary.sender.also {
                        check(it.setTrack(video, false))
                        it.setStreams(listOf("android-screen-share"))
                        val parameters = it.parameters
                        parameters.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
                        for (encoding in parameters.encodings) {
                            encoding.maxFramerate = 30
                            encoding.maxBitrateBps = 8_000_000
                        }
                        it.setParameters(parameters)
                    }
                    pc.createAnswer(object : SdpCallbacks() {
                        override fun onCreateSuccess(description: SessionDescription) = post {
                            val sdp = directUdpSdp(tuneVideoSdp(description.description, omitStartBitrate = true))
                            AnswerBinding.fingerprints(sdp)
                            pc.setLocalDescription(object : SdpCallbacks() {
                                override fun onSetSuccess() = post {
                                    val body = JSONObject().put("sdp", sdp).put("directOnly", true)
                                        .put("issuedAt", System.currentTimeMillis()).put("permissions", JSONArray(listOf("view")))
                                        .put("remembered", true).put("authorizedPermissions", JSONArray(listOf("view")))
                                        .put("androidScreenShare", true)
                                    if (audioChannel != null && audioSender != null) body.put("androidPlaybackAudio", true)
                                    if (proof != null) body.put("proof", proof)
                                    check(signaling.relay(peer, "answer", id, body))
                                    answered = true
                                    accepted()
                                    for (candidate in outgoing) signaling.relay(peer, "candidate", id, candidate)
                                    outgoing.clear()
                                    main.post(stats)
                                }
                            }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
                        }
                    }, MediaConstraints())
                }
            }, SessionDescription(SessionDescription.Type.OFFER, offer.sdp))
            changed("正在建立 UDP P2P 屏幕共享")
            main.postDelayed(routeTimeout, 20_000)
            main.postDelayed(maximumTime, 2 * 60 * 60_000L)
        } catch (_: Exception) {
            close("无法启动 Android 屏幕共享")
        }
    }

    fun updateSize(realWidth: Int, realHeight: Int) { post { resize(realWidth, realHeight) } }

    private fun resize(realWidth: Int, realHeight: Int) {
        if (realWidth <= 0 || realHeight <= 0) return
        val (newWidth, newHeight) = shareCaptureSize(realWidth, realHeight)
        if (newWidth == width && newHeight == height) return
        width = newWidth
        height = newHeight
        ink.clear()
        capturer?.changeCaptureFormat(width, height, 30)
        screenSource?.adaptOutputFormat(width, height, 30)
        announceDisplay()
    }

    fun receive(kind: String, body: JSONObject) {
        if (closed) return
        when (kind) {
            "close" -> close("观看设备已断开", notify = false)
            "offer" -> close("连接已变化，请重新申请共享")
            "candidate" -> {
                val candidate = body.optJSONObject("candidate") ?: return
                val line = (candidate.opt("candidate") as? String)?.takeIf { it.length <= 4096 && isDirectUdpCandidate(it) &&
                    !isUnusableIceCandidate(it) } ?: return
                val index = folderWireInteger(candidate.opt("sdpMLineIndex"))?.takeIf { it in 0..32 }?.toInt() ?: return
                val mid = (candidate.opt("sdpMid") as? String)?.takeIf { it.length <= 64 } ?: index.toString()
                val value = IceCandidate(mid, index, line)
                if (remoteSet) connection?.addIceCandidate(value) else if (incoming.size < 96) incoming.add(value)
            }
        }
    }

    private fun observeRoute(values: Map<String, RTCStats>) {
        if (!answered) return
        val pairs = values.values.filter { it.type == "transport" }.map {
            val pair = values[it.members["selectedCandidatePairId"] as? String]
                ?.takeIf { candidate -> candidate.type == "candidate-pair" && candidate.members["state"] == "succeeded" }
            route(values[pair?.members?.get("localCandidateId") as? String]) to
                route(values[pair?.members?.get("remoteCandidateId") as? String])
        }
        when (verifyDirectPath(pairs)) {
            DirectPathVerification.REJECTED -> close("屏幕共享需要 UDP P2P 直连")
            DirectPathVerification.PENDING -> if (verified) close("屏幕共享直连已中断")
            DirectPathVerification.VERIFIED -> {
                if (!verified) {
                    verified = true
                    audioSender?.allowed = true
                    screenTrack?.setEnabled(true)
                    if (control?.state() == DataChannel.State.OPEN) {
                        main.removeCallbacks(routeTimeout)
                        changed("正在共享屏幕 · UDP P2P 直连")
                    }
                }
                if (!displayed) announceDisplay()
            }
        }
    }

    private fun route(value: RTCStats?) = value?.members?.let {
        CandidateRoute(it["candidateType"] as? String, it["protocol"] as? String, it["relayProtocol"] as? String)
    }

    private fun announceDisplay() {
        displayed = sendInput(JSONObject().put("type", "displays").put("current", androidShareDisplay)
            .put("displays", JSONArray().put(JSONObject().put("id", androidShareDisplay).put("label", "Android 屏幕")
                .put("width", width).put("height", height))))
    }

    private fun sendInput(packet: JSONObject): Boolean {
        if (closed || !verified) return false
        val channel = control ?: return false
        if (channel.state() != DataChannel.State.OPEN || channel.bufferedAmount() > 16_384) return false
        return channel.send(DataChannel.Buffer(ByteBuffer.wrap(packet.toString().toByteArray(Charsets.UTF_8)), false))
    }

    private fun receiveInput(packet: JSONObject, size: Int) {
        if (!verified || closed) return
        val now = SystemClock.elapsedRealtime()
        when (packet.opt("type")) {
            "latency-ping" -> if (size <= 128 && now - lastPing >= 250) {
                val nonce = folderWireInteger(packet.opt("nonce"))?.takeIf { it in 0..Int.MAX_VALUE } ?: return
                lastPing = now
                sendInput(JSONObject().put("type", "latency-pong").put("nonce", nonce))
            }
            "quality" -> if (size <= 240 && now - lastQuality >= 750) {
                lastQuality = now
                receiveQuality(packet)
            }
            "view-ink", "view-ink-hello", "view-ink-end" -> ink.handle(packet, size, now)
        }
    }

    private fun receiveQuality(packet: JSONObject) {
        val requestedWidth = folderWireInteger(packet.opt("width"))?.takeIf { it in 0..3840 }?.toInt() ?: return
        val requestedHeight = folderWireInteger(packet.opt("height"))?.takeIf { it in 0..2160 }?.toInt() ?: return
        val requestedFps = folderWireInteger(packet.opt("fps"))?.takeIf { it in 0..144 }?.toInt() ?: return
        val requestedBitrate = folderWireInteger(packet.opt("bitrateKbps"))?.takeIf { it in 0..50_000 }?.toInt() ?: return
        val active = sender ?: return
        val parameters = active.parameters
        for (encoding in parameters.encodings) {
            encoding.maxFramerate = requestedFps.takeIf { it > 0 }?.coerceAtMost(30) ?: 30
            encoding.maxBitrateBps = (requestedBitrate.takeIf { it > 0 }?.coerceAtMost(8_000) ?: 8_000) * 1_000
            encoding.scaleResolutionDownBy = if (requestedHeight > 0) maxOf(1.0, height.toDouble() / requestedHeight) else 1.0
        }
        val result = active.setParameters(parameters)
        val response = JSONObject().put("type", "quality-result").put("ok", result)
            .put("width", requestedWidth).put("height", requestedHeight)
            .put("fps", requestedFps).put("bitrateKbps", requestedBitrate)
        if (packet.optString("request").length in 1..64) response.put("request", packet.optString("request"))
        sendInput(response)
    }

    fun close(reason: String, notify: Boolean = true, signalReason: String = "android-share-ended") {
        if (closed) return
        ink.clear()
        closed = true
        main.removeCallbacksAndMessages(null)
        if (notify && signaling.ready) runCatching {
            signaling.relay(peer, "close", id, JSONObject().put("reason", signalReason))
        }
        audioSender?.close()
        audioSender = null
        control?.run { unregisterObserver(); close(); dispose() }
        control = null
        audioChannel?.run { close(); dispose() }
        audioChannel = null
        screenTrack?.setEnabled(false)
        capturer?.let { runCatching { it.stopCapture() }; it.dispose() }
        capturer = null
        texture?.dispose()
        texture = null
        connection?.run { close(); dispose() }
        connection = null
        screenTrack?.dispose()
        screenTrack = null
        screenSource?.dispose()
        screenSource = null
        ended(reason)
    }

    private fun post(action: () -> Unit) {
        main.post {
            if (!closed) runCatching { action() }.onFailure { close("无法继续 Android 屏幕共享") }
        }
    }

    private open inner class SdpCallbacks : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String) { post { close("无法生成 Android 屏幕共享会话") } }
        override fun onSetFailure(error: String) { post { close("无法协商 Android 屏幕共享会话") } }
    }

    private inner class Observer : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onRenegotiationNeeded() = Unit

        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            post {
                if (state == PeerConnection.IceConnectionState.FAILED ||
                    state == PeerConnection.IceConnectionState.DISCONNECTED && verified) close("屏幕共享直连已中断")
            }
        }

        override fun onIceCandidate(value: IceCandidate) {
            if (!isDirectUdpCandidate(value.sdp) || isUnusableIceCandidate(value.sdp)) return
            val body = JSONObject().put("candidate", JSONObject().put("candidate", value.sdp)
                .put("sdpMid", value.sdpMid).put("sdpMLineIndex", value.sdpMLineIndex))
            post {
                if (answered && signaling.ready) signaling.relay(peer, "candidate", id, body)
                else if (outgoing.size < 96) outgoing.add(body)
            }
        }

        override fun onDataChannel(channel: DataChannel) {
            main.post {
                if (closed || channel.label() != "input" || control != null) {
                    channel.close()
                    channel.dispose()
                    return@post
                }
                control = channel
                channel.registerObserver(object : DataChannel.Observer {
                    override fun onBufferedAmountChange(previousAmount: Long) = Unit
                    override fun onStateChange() { post {
                        if (channel.state() == DataChannel.State.CLOSED) close("观看通道已关闭")
                        else {
                            if (verified && channel.state() == DataChannel.State.OPEN) {
                                main.removeCallbacks(routeTimeout)
                                changed("正在共享屏幕 · UDP P2P 直连")
                            }
                            announceDisplay()
                        }
                    } }
                    override fun onMessage(buffer: DataChannel.Buffer) {
                        val size = buffer.data.remaining()
                        if (buffer.binary || size !in 2..2048 || pendingInput.incrementAndGet() > 24) {
                            if (!buffer.binary && size in 2..2048) pendingInput.decrementAndGet()
                            return
                        }
                        val bytes = ByteArray(size).also { buffer.data.get(it) }
                        main.post {
                            pendingInput.decrementAndGet()
                            if (!closed && verified) runCatching { receiveInput(JSONObject(bytes.toString(Charsets.UTF_8)), size) }
                        }
                    }
                })
                announceDisplay()
            }
        }
    }
}

private fun shareCaptureSize(width: Int, height: Int): Pair<Int, Int> {
    require(width > 0 && height > 0)
    val scale = minOf(1.0, 1920.0 / maxOf(width, height), 1080.0 / minOf(width, height))
    return ((width * scale).toInt().coerceAtLeast(2) and -2) to ((height * scale).toInt().coerceAtLeast(2) and -2)
}
