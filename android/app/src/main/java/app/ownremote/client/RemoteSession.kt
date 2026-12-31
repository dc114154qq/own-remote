package app.ownremote.client

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.content.ClipData
import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.AddIceObserver
import org.webrtc.AudioTrack
import org.webrtc.CandidatePairChangeEvent
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.VideoSink
import org.webrtc.VideoTrack
import org.webrtc.RTCStats
import java.nio.ByteBuffer
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.roundToInt

internal data class RemoteDisplay(val id: String, val label: String, val width: Int, val height: Int, val scaleFactor: Float = 1f)
internal enum class DisplaySwitchEvent { WAITING_FOR_FRAME, COMPLETE, REJECTED, TIMED_OUT }

internal class InputMessageBacklog {
    enum class Admission { ACCEPTED, DROP, CONTROL_OVERFLOW }

    private val clipboard = Semaphore(4)
    private val control = Semaphore(64)
    private val overflow = AtomicBoolean()

    private fun permits(type: String) = if (type == "clipboard") clipboard else control

    fun admit(type: String): Admission {
        if (overflow.get()) return Admission.DROP
        if (permits(type).tryAcquire()) return Admission.ACCEPTED
        return if (type != "clipboard" && overflow.compareAndSet(false, true)) Admission.CONTROL_OVERFLOW else Admission.DROP
    }

    fun finish(type: String) = permits(type).release()
}

internal class RemoteSession(
    context: Context,
    private val identity: DeviceIdentity,
    private val signaling: Signaling,
    val origin: String,
    val peer: String,
    private val pairingSecret: ByteArray?,
    private val requestedPermissions: SessionPermissions,
    private val quickConnect: Boolean,
    private val recoverFrom: String?,
    private val recoveryExpiresAt: Long?,
    private val renderer: VideoSink,
    private val status: (String) -> Unit,
    private val onClipboard: (String) -> Unit,
    private val onQualityResult: (Boolean, String?) -> Unit,
    private val onReadyForQuality: () -> Unit,
    private val onDecodedQuality: (String?) -> Unit,
    private val onVideoDelivery: (String?) -> Unit,
    private val onHostVideo: (String?) -> Unit,
    private val onIceDiagnostics: (String?) -> Unit,
    private val onDisplays: (String, List<RemoteDisplay>) -> Unit,
    private val onDisplaySwitch: (DisplaySwitchEvent) -> Unit,
    private val onPrivacyState: (Boolean, Boolean, String) -> Unit,
    private val onHostMacs: (List<String>) -> Unit,
    private val onPowerResult: (String, Boolean) -> Unit,
    private val onQuickLatency: (String) -> Unit,
    private val onPaired: () -> Unit,
    onFileStatus: (String) -> Unit,
    onFileOffer: (FileOffer) -> Unit,
    private val ended: (String) -> Unit,
    factory: PeerConnectionFactory,
    private val omitStartBitrateHint: Boolean,
    pointerRefreshHz: Float = 60f,
    val fileOnly: Boolean = false,
    val tcpOnly: Boolean = false,
    val viewingConnection: Boolean = false,
    val lowLatency: Boolean = false,
    private val onFileReady: (Boolean) -> Unit = {},
    private val onDirectFailure: (String) -> Unit = {},
    val separateAudio: Boolean = false,
    private val onSeparateAudio: (Boolean) -> Unit = {},
    private val onNetworkHandoffStarted: (Long) -> Unit = {},
    private val onClipboardImagePrompt: (ClipboardImagePrompt?) -> Unit = {},
    private val onClipboardImage: (ClipData) -> Boolean = { false },
    private val canReadClipboardImage: () -> Boolean = { false },
    onFolderReady: (Boolean) -> Unit = {},
    onFolderOffer: (FolderOffer?) -> Unit = {},
    onBrowseReady: (Boolean) -> Unit = {},
    onBrowseOfferCancelled: (FileOffer) -> Unit = {},
    private val onRemoteAppCatalogChanged: () -> Unit = {},
    private val onRemoteAppResult: (RemoteAppOutcome) -> Unit = {},
    private val onScreenModeCatalogChanged: () -> Unit = {},
    private val onScreenModeUpdate: (ScreenModeUpdate) -> Unit = {},
    private val onViewModeChanged: () -> Unit = {},
    private val onInkStopped: () -> Unit = {},
    private val onHostOutputMuteChanged: (available: Boolean, muted: Boolean, notice: String?) -> Unit = { _, _, _ -> },
    private val onTcpMappingStateChanged: (TcpMappingState) -> Unit = {},
    private val wirelessDisplaySpec: Triple<Int, Int, Int>? = null,
    private val requireAndroidShare: Boolean = false,
    private val onVirtualDisplayStateChanged: (JSONObject) -> Unit = {},
    private val onCursorEnabled: (Boolean) -> Unit = {},
    private val onCursorPosition: (RemoteCursorPosition?) -> Unit = {},
    private val onCursorOffScreen: (CursorShape, String?) -> Unit = { _, _ -> },
    private val onCursorBitmap: (CursorBitmapPacket?) -> Unit = {},
    private val onSecureDesktopState: (Boolean) -> Unit = {},
    private val onAuthorizationRevoked: () -> Unit = {},
    preparedOffer: PreparedDesktopOffer? = null,
    private val retryWithoutLogin: () -> Unit = {},
    private val allowRelayFallback: Boolean = false,
    private val hdrSurface: HdrViewerSurface? = null,
    private val hdrDecoderName: () -> String? = { null },
    private val onHdrStatus: (String?) -> Unit = {},
) {
    private val dataOnly: Boolean get() = fileOnly || tcpOnly

    init {
        require(!(fileOnly && tcpOnly))
        require(!separateAudio || (!dataOnly && !lowLatency))
        require(!viewingConnection || (!dataOnly && quickConnect && pairingSecret == null &&
            requestedPermissions == SessionPermissions.viewOnly && identity.quickPermissions(origin, peer) != null))
        require(preparedOffer == null || (quickConnect && !dataOnly && pairingSecret == null && recoverFrom == null &&
            !requireAndroidShare && wirelessDisplaySpec == null && identity.quickPermissions(origin, peer) != null &&
            preparedOffer.target == DesktopOfferTarget(origin, peer, lowLatency)))
    }

    val id = randomId(16)
    private val main = Handler(Looper.getMainLooper())
    private var hdrQuality: VideoQuality? = null
    private var hdrRequest: String? = null
    private var hdrSourcePaused = false
    private var hdrViewer: HdrViewerConnection? = null
    private var offeredStartupHdr: String? = null
    private var pendingStartupHdrOffer: JSONObject? = null
    private val hdrDeadline = Runnable { closeHdrViewer("HDR 连接超时") }
    private val hdrStartupDeadline = Runnable { closeHdrViewer("未收到首个 HDR 画面") }
    private var hostPair = false
    private var hdrWaitingForRoute = false
    private val restartHdrViewer = Runnable { requestHdrViewer() }
    private val moveIntervalMillis = pointerMoveInterval(pointerRefreshHz)
    private val requested = when {
        fileOnly -> {
            require(pairingSecret == null && requestedPermissions.files && identity.allowsStandaloneFiles(origin, peer))
            listOf("files")
        }
        tcpOnly -> {
            require(pairingSecret == null && requestedPermissions.input && identity.quickPermissions(origin, peer)?.input == true)
            listOf("tcp")
        }
        else -> requestedPermissions.scopes()
    }
    private val pendingCandidates = ArrayList<IceCandidate>()
    private val outgoingCandidates = ArrayList<JSONObject>()
    private val recentSignals = LinkedHashSet<String>()
    private var closed = false
    private var answered = false
    private var relayFallback = false
    private var waitingForRelay = false
    private var relayAttempted = false
    private var relayIceServer: PeerConnection.IceServer? = null
    private val usingRelay: Boolean get() = relayIceServer != null
    private var offeredStartupQuality: VideoQuality? = null
    private var appliedStartupQuality: JSONObject? = null
    private var rememberedGrant = false
    private var supportsSessionReconnect = false
    private var lastAnswerAt = 0L
    private val peerWasPinned = identity.isTrusted(origin, peer)
    private var boundAnswer: AnswerBinding? = null
    private var processingAnswer = false
    private var offerSent = false
    private var initialOfferSent = false
    private var offerInFlight = false
    private var restarting = false
    private var wasConnected = false
    private var directRestartTried = false
    private var recovering = false
    private var selectedIcePairId: String? = null
    private var networkHandoff: NetworkIceHandoff? = null
    private var repeatDirectRestart = false
    private val restartBudget = DirectRestartBudget()
    private var pendingNetworkHandoff: Long? = null
    private val pendingNetworkHandoffTimer = Runnable { startPendingNetworkHandoff() }
    private var permittedInput = false
    private var windowsLocked = false
    var windowsBoot = false
        private set
    private var windowsSignInAvailable = false
    private var waitingForWindowsSignIn = false
    private val windowsSignInTimeout = Runnable {
        if (waitingForWindowsSignIn && !closed && windowsLocked) {
            waitingForWindowsSignIn = false
            identity.saveWindowsPassword(origin, peer, null)
            onPowerResult("windows-sign-in-timeout", false)
        }
    }
    private var atomicKeyChords = false
    private var preciseTrackpad = false
    private var motionChannel: DataChannel? = null
    private var motionSupported = false
    private var fastTrackpadSupported = false
    private val trackpadHistory = TrackpadHistory()
    private val trackpadIdle = Runnable {
        if (canInput()) finishTrackpadMotion() else discardTrackpadHistory()
    }
    private var motionEpoch = 0
    private var motionSequence = 0
    private var motionReady = false
    private var motionFenceAt = 0L
    private var pointerButtons = 0
    private var lastInputDisplay = ""
    private var cursorChannel: DataChannel? = null
    private var cursorChannelAdopted = false
    private val cursorState = CursorReceiveState()
    private val pendingCursorDatagram = AtomicReference<CursorDatagram?>()
    private var lastCursorPosition: RemoteCursorPosition? = null
    private var hasCursorSample = false
    private var lastCursorOffScreen = false
    private var lastCursorHintShape = CursorShape.ARROW
    private var lastCursorHintBitmapId: String? = null
    private var latestHover: Pair<Float, Float>? = null
    private var hoverAnchor: Pair<Float, Float>? = null
    private var lastHoverAt = 0L
    private val scheduledHover = Runnable { flushHover() }
    private val viewingInk = ViewingInk(::randomInkRequest, ::sendViewingInk)
    private var inkStartPending = false
    private var inkBeforeStart: List<InkPoint>? = null
    private var inkFlushScheduled = false
    private val flushInk = Runnable { scheduleViewingInk() }
    private var permittedClipboard = false
    private var permittedFiles = false
    @Volatile private var directPathVerified = false
    private val pendingFrameLock = Any()
    private var pendingVerifiedFrame: org.webrtc.VideoFrame? = null
    private val releasePendingFrame = Runnable { clearPendingVerifiedFrame() }
    private val guardedRenderer = VideoSink { frame ->
        if (directPathVerified) {
            renderer.onFrame(frame)
            return@VideoSink
        }
        var stale: org.webrtc.VideoFrame? = null
        synchronized(pendingFrameLock) {
            if (directPathVerified) {
                // Route verified concurrently before lock acquisition.
            } else if (!closed) {
                stale = pendingVerifiedFrame
                frame.retain()
                pendingVerifiedFrame = frame
                main.removeCallbacks(releasePendingFrame)
                main.postDelayed(releasePendingFrame, 500L)
                stale?.release()
                return@VideoSink
            } else {
                return@VideoSink
            }
        }
        renderer.onFrame(frame)
    }
    private var directPathRevision = 0
    private var lastDirectProbe: String? = null
    private var descriptionApplied = false
    private var localUdpObserved = false
    private var localGatheringComplete = false
    private var remoteUdpObserved = false
    private var remoteEndOfCandidates = false
    private var remoteAdded = 0
    private var remoteRejected = 0
    private var lastSelectedPairId: String? = null
    private var previousRestartPairId: String? = null
    private var iceStageTransport = IceStageTransport()
    private val physicalKeyboard = PhysicalKeyState { code, down ->
        sendInput(JSONObject().put("type", "key").put("code", code).put("down", down))
    }
    private var pictureInPicture = false
    private var hostViewOnly: Boolean? = null
    @Volatile private var clipboardRevision = 0
    var viewOnlyOverride = false
        set(value) {
            if (field == value) return
            if (!value) invalidateViewingInk()
            field = value
            if (value) {
                releaseGamepad()
                physicalKeyboard.clear()
                discardMove()
                resetHover()
                pointerButtons = 0
                if (permittedInput && channelReady() && ((inputChannel?.bufferedAmount() ?: Long.MAX_VALUE) > maxInputBuffer ||
                    !sendInputPacket(JSONObject().put("type", "release")))) {
                    fail("无法释放远程输入，已结束连接")
                    return
                }
            }
            clipboardRevision++
            clipboardImages?.refresh()
            if (value) files?.rejectPendingOffers()
            files?.refreshBrowse()
            if (!notifyHostViewMode()) return
            refreshRemoteAppAccess()
            refreshScreenModeAccess()
            tcpMapping?.refresh()
            if (value) clearHostOutputMuteState()
            onViewModeChanged()
            if (currentlyConnected) updateStats()
        }
    private var currentlyConnected = false
    private var restartCount = 0
    private var video: VideoTrack? = null
    private var audio: AudioTrack? = null
    private var androidShareHost = false
    fun isAndroidScreenShare() = androidShareHost
    private var androidPlaybackAudio = false
    private var androidAudioChannel: DataChannel? = null
    private var androidAudioReceiver: AndroidShareAudioReceiver? = null
    var audioMuted = false
        set(value) {
            field = value
            audio?.setEnabled(!value && routeAllowed())
            refreshAndroidShareAudio()
        }
    private val observer = ConnectionObserver()
    // WebRTC freezes the pool size once the first local description has been set.
    private val candidatePoolSize = if (preparedOffer == null) 0 else 1
    private val deviceLogin = preparedOffer?.credentials()
    private val connection = preparedOffer?.bind(observer) ?: factory.createPeerConnection(directPeerConfiguration(origin), observer)
        ?: error("无法创建 WebRTC 连接")
    private val inputChannel: DataChannel?
    private val files: FileTransfers?
    private val clipboardImages: ClipboardImages?
    private val tcpMapping: TcpMappingClient?
    private val gamepadChannel: DataChannel?
    private var gamepadSeq = 0u
    private var gamepadHeld = GamepadState.NEUTRAL
    private val keepGamepadState = object : Runnable {
        override fun run() {
            if (!canInput() || gamepadHeld == GamepadState.NEUTRAL || closed) return
            sendGamepadFrame(gamepadHeld)
            main.postDelayed(this, 100)
        }
    }
    private var hostOutputMuteAvailable = false
    private var hostOutputMuteActive = false
    private var hostOutputMuteRequestId: String? = null
    private var virtualDisplayState: JSONObject? = null
    private var wirelessDisplayRequested = false
    private val hostOutputMuteTimeout = Runnable {
        if (hostOutputMuteRequestId != null) {
            hostOutputMuteRequestId = null
            onHostOutputMuteChanged(hostOutputMuteAvailable, hostOutputMuteActive, "未收到被控电脑静音确认")
        }
    }
    private val inputMessageBacklog = InputMessageBacklog()
    private var pendingMove: JSONObject? = null
    private val pendingRelativeMoves = PendingRelativeMoves()
    private var lastMoveAt = 0L
    private val scheduledMove = Runnable { sendPendingMove() }
    private var lastVideoStats: Pair<String, VideoTimings>? = null
    private var lastHostVideoAt: Long? = null
    private val localPublicIpv6 = mutableSetOf<String>()
    private val remotePublicIpv6 = mutableSetOf<String>()
    private var pingNonce = 0
    private var pingSentAt = 0L
    private var inputRtt: Long? = null
    private var inputRttAt = 0L
    private var iceProbeSample: IceProbeSample? = null
    private var iceProbeMeasured: Pair<Long, IceProbeWindow>? = null
    private var pendingQuality: VideoQuality? = null
    private var displayIds = emptySet<String>()
    private var hostReportsDisplaySwitch = false
    private data class DisplaySwitch(val target: String, val previous: String, val expectsResult: Boolean)
    private var pendingDisplaySwitch: DisplaySwitch? = null
    private var waitingForDisplayFrame = false
    private val displaySwitchTimeout = Runnable {
        if (pendingDisplaySwitch != null) onDisplaySwitch(DisplaySwitchEvent.TIMED_OUT)
    }
    private var sessionEstablished = false
    private var fileReady = false
    private val qualityTimeout = Runnable {
        pendingQuality = null
        onQualityResult(false, null)
    }
    private val remoteApps = RemoteApps()
    @Volatile private var remoteAppRevision = 0
    private var remoteAppGateOpen = false
    private var remoteAppCatalogAttempts = 0
    private val remoteAppCatalogPoll = object : Runnable {
        override fun run() {
            val channel = inputChannel ?: return
            if (!remoteAppAccess() || remoteApps.catalog != null) return
            remoteAppCatalogAttempts++
            if (channel.bufferedAmount() <= 32_768) sendInputPacket(remoteApps.catalogRequest())
            if (remoteAppCatalogAttempts < 6) main.postDelayed(this, 1_500)
        }
    }
    private val remoteAppTimeout = Runnable {
        if (remoteAppAccess() && remoteApps.timeout()) onRemoteAppResult(RemoteAppOutcome.TIMED_OUT)
    }
    private val screenModes = ScreenModes()
    @Volatile private var screenModeRevision = 0
    private var screenModeGateOpen = false
    private var screenModeQueryAttempts = 0
    private var screenModeReplied = false
    private val screenModeQuery = object : Runnable {
        override fun run() {
            val channel = inputChannel ?: return
            if (!screenModeAllowed() || screenModes.blocksInput || screenModeReplied) return
            screenModeQueryAttempts++
            if (channel.bufferedAmount() <= 32_768) sendInputPacket(JSONObject().put("type", "screen-mode-query"))
            if (screenModeQueryAttempts < 6) main.postDelayed(this, 1_500)
        }
    }
    private val screenModeTimeout = Runnable { screenModes.interrupt()?.let(::screenModeUpdated) }

    private val fallback = Runnable { recoverConnection() }
    private val deadline = Runnable {
        when {
            !answered -> fail(directHostNoAnswer)
            !currentlyConnected || recovering || !routeAllowed() -> fail("建立连接超时")
        }
    }
    private val networkHandoffDeadline = Runnable {
        if (networkHandoff != null) {
            setDirectPathVerified(false)
            fail(directPathFailed)
        }
    }
    private val directDeadline = Runnable { if (!directPathVerified) onPathTimeout() }
    private val relayCredentialDeadline = Runnable { receiveTurnIce(null) }
    private val fileChannelDeadline = Runnable { if (!canTransfer()) fail("文件通道连接超时") }
    private val desktopChannelDeadline = Runnable {
        if (!sessionEstablished && directPathVerified && !channelReady()) fail("建立连接超时")
    }
    private val quickAnswerDeadline = Runnable {
        if (!answered) fail(directHostNoAnswer)
    }
    private val reconnectDeadline = Runnable {
        if (!sessionEstablished) fail("自动重连超时，请从设备列表重新连接")
    }
    private val stats = object : Runnable {
        override fun run() {
            if (closed || !currentlyConnected) return
            if (lastHostVideoAt?.let { SystemClock.elapsedRealtime() - it >= 4_000L } == true) clearHostVideo()
            updateStats()
            if (directPathVerified) sendTimingPing()
            main.postDelayed(this, if (directPathVerified) 1_500L else 50L)
        }
    }
    private val directProbe = object : Runnable {
        override fun run() {
            if (closed || (directPathVerified && sessionEstablished && !recovering)) return
            if (offerSent && !offerInFlight) {
                val generation = restartCount
                val revision = directPathRevision
                connection.getStats { report -> post {
                    if (restartCount == generation && directPathRevision == revision) {
                        captureIceStage(report.statsMap)
                        lastDirectProbe = summarizeDirectProbe(report.statsMap)
                    }
                } }
            }
            main.postDelayed(this, 1_200)
        }
    }

    init {
        inputChannel = if (dataOnly) null else watchInputChannel(connection.createDesktopInput(lowLatency))
        clipboardImages = if (!dataOnly && requestedPermissions.clipboard) {
            connection.createDataChannel("clipboard-images", DataChannel.Init())?.let { channel ->
                ClipboardImages(context, channel, {
                    canUseClipboard() && canReadClipboardImage()
                }, onFileStatus, onClipboardImagePrompt, onClipboardImage)
            }
        } else null
        files = if (!tcpOnly && requestedPermissions.files) {
            val channel = checkNotNull(connection.createDataChannel("files", DataChannel.Init()))
            FileTransfers(context, origin, identity.id, peer, channel, onFileStatus, onFileOffer,
                onChannelState = if (fileOnly) ::onStandaloneFileState else null,
                canStartTransfer = { fileOnly || !isViewingOnly() },
                onFolderReady = onFolderReady, askToSaveFolder = onFolderOffer,
                canBrowseFiles = ::fileBrowseTransportReady, onBrowseReady = onBrowseReady,
                onBrowseOfferCancelled = onBrowseOfferCancelled)
        } else null
        tcpMapping = if (tcpOnly || (!fileOnly && requestedPermissions.input)) {
            connection.createDataChannel("tcp-map-v1", DataChannel.Init())?.let { channel ->
                TcpMappingClient(
                    channel,
                    {
                        !closed && sessionEstablished && !recovering && !offerInFlight && !pictureInPicture &&
                            (if (tcpOnly) routeAllowed() && currentlyConnected && answered else canInput())
                    },
                    onTcpMappingStateChanged,
                    onChannelState = if (tcpOnly) ::onStandaloneTcpState else null,
                )
            }
        } else null
        gamepadChannel = if (!dataOnly && requestedPermissions.input) {
            connection.createDataChannel("gamepad-v1", DataChannel.Init().apply {
                ordered = false
                maxRetransmits = 0
            })
        } else null
    }

    private fun watchInputChannel(channel: DataChannel): DataChannel {
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = post {
                if (channel.state() != DataChannel.State.OPEN) {
                    physicalKeyboard.clear()
                    invalidateViewingInk()
                    if (channel.state() == DataChannel.State.CLOSING || channel.state() == DataChannel.State.CLOSED) {
                        disableCursor()
                    }
                }
                signalSessionReady()
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val size = buffer.data.remaining()
                if (buffer.binary || size !in 1..maxClipboardMessage) return
                val appsRevision = remoteAppRevision
                val modesRevision = screenModeRevision
                val capturedClipboardRevision = clipboardRevision
                val bytes = ByteArray(size).also { buffer.data.get(it) }
                val message = runCatching { JSONObject(bytes.toString(Charsets.UTF_8)) }.getOrNull() ?: return
                val type = message.optString("type")
                when (inputMessageBacklog.admit(type)) {
                    InputMessageBacklog.Admission.ACCEPTED -> Unit
                    InputMessageBacklog.Admission.DROP -> return
                    InputMessageBacklog.Admission.CONTROL_OVERFLOW -> {
                        post { fail("会话控制消息积压，已断开连接") }
                        return
                    }
                }
                // Keep the reliable channel's order, including displays before cursor-state.
                post {
                    inputMessageBacklog.finish(type)
                    runCatching {
                        when (type) {
                            "clipboard" -> if (capturedClipboardRevision == clipboardRevision && canUseClipboard()) {
                                val text = message.getString("text")
                                if (text.length <= maxClipboardText) onClipboard(text)
                            }
                            "quality-result" -> receiveQualityResult(message)
                            "hdr-media-offer" -> receiveHdrOffer(message)
                            "hdr-media-sdr" -> if (hdrRequest != null && message.opt("request") == hdrRequest &&
                                message.opt("display") == lastInputDisplay && hdrRouteReady()) {
                                hdrSourcePaused = true
                                main.removeCallbacks(hdrDeadline)
                                main.removeCallbacks(hdrStartupDeadline)
                                hdrViewer?.pauseOnSdr()
                                hdrSurface?.switchingSource()
                                onHdrStatus("当前显示器为 SDR，切回 HDR 屏后自动恢复")
                            }
                            "hdr-media-ended" -> if (hdrRequest != null && message.opt("request") == hdrRequest) {
                                closeHdrViewer("当前显示器或连接无法提供 HDR", notify = false)
                            }
                            "latency-pong" -> receiveTimingPong(message)
                            "motion-ready" -> {
                                if (motionFenceAt != 0L && message.opt("epoch") == motionEpoch) {
                                    motionFenceAt = 0L
                                    motionReady = true
                                    main.removeCallbacks(scheduledHover)
                                    if (latestHover != null) scheduleHover()
                                }
                            }
                            "trackpad-ready" -> {
                                val epoch = message.opt("epoch") as? Int
                                val sequence = message.opt("seq") as? Int
                                if (epoch != null && sequence != null) trackpadHistory.acknowledge(epoch, sequence)
                            }
                            "displays" -> receiveDisplays(message)
                            "cursor-state" -> if (size <= CursorDatagram.maxBytes) receiveCursorState(message)
                            "cursor-bitmap" -> if (size <= CursorBitmapPacket.maxBytes) receiveCursorBitmap(message)
                            "display-switch-result" -> receiveDisplaySwitchResult(message)
                            "view-ink-ready", "view-ink-stop" -> if (size <= 256) receiveViewingInk(message)
                            "privacy-state" -> if (size <= 96 && message.opt("enabled") is Boolean) {
                                onPrivacyState(message.optBoolean("enabled"), message.optBoolean("failed"), message.optString("error"))
                            }
                            "secure-desktop-state" -> if (size <= 96) {
                                (message.opt("locked") as? Boolean)?.let { updateSecureDesktop(it, message.opt("canSignIn") == true) }
                            }
                            "windows-sign-in-result" -> if (size <= 80 && waitingForWindowsSignIn && message.opt("accepted") == false) {
                                waitingForWindowsSignIn = false
                                main.removeCallbacks(windowsSignInTimeout)
                                onPowerResult("windows-sign-in", false)
                            }
                            "host-info" -> receiveHostInfo(message)
                            "host-video-stats" -> if (size <= 260 && channelReady() && answered) receiveHostVideo(message)
                            "power-result" -> onPowerResult(message.optString("action", ""), message.optBoolean("ok", false))
                            "remote-apps", "remote-app-result" -> if (appsRevision == remoteAppRevision) {
                                receiveRemoteAppMessage(message, size)
                            }
                            "screen-mode-list", "screen-mode-result" -> if (modesRevision == screenModeRevision) {
                                receiveScreenModeMessage(message, size)
                            }
                            "host-output-mute-state" -> receiveHostOutputMuteState(message)
                            "virtual-display-state" -> {
                                virtualDisplayState = message
                                onVirtualDisplayStateChanged(message)
                            }
                        }
                    }
                }
            }
        })
        return channel
    }

    fun start() {
        status(when {
            recoverFrom != null -> "正在重新连接原电脑"
            fileOnly -> "正在连接文件传输"
            tcpOnly -> "正在连接独立端口映射"
            quickConnect -> "正在快速连接"
            else -> "等待 Windows 确认"
        })
        main.postDelayed(deadline, 60_000)
        main.post(directProbe)
        if (quickConnect || dataOnly) {
            main.postDelayed(quickAnswerDeadline, 12_000)
            main.postDelayed(directDeadline, directTimeoutMillis)
        }
        recoveryExpiresAt?.let { main.postDelayed(reconnectDeadline, (it - SystemClock.elapsedRealtime()).coerceAtLeast(0)) }
        makeOffer(false)
    }

    fun receive(from: String, message: JSONObject) {
        if (closed || from != peer || message.optString("session") != id) return
        val kind = message.optString("kind")
        if (kind !in setOf("answer", "candidate", "close")) return
        val encoded = message.optString("body")
        val signature = message.optString("signature")
        if (signature in recentSignals || encoded.length > 64 * 1024) return
        if (!DeviceIdentity.verify(from, signalText(from, identity.id, kind, id, encoded), signature)) return
        recentSignals.add(signature)
        if (recentSignals.size > 512) recentSignals.remove(recentSignals.first())
        try {
            val body = JSONObject(fromBase64(encoded, 48 * 1024).toString(Charsets.UTF_8))
            when (kind) {
                "answer" -> applyAnswer(body)
                "candidate" -> acceptCandidate(body)
                "close" -> {
                    if (!answered && deviceLogin != null && body.opt("reason") == "login-expired") {
                        close(notifyPeer = false, reason = "正在重新建立直连")
                        retryWithoutLogin()
                        return
                    }
                    if (body.opt("reason") == "authorization-revoked") {
                        onAuthorizationRevoked()
                        close(notifyPeer = false, reason = "被控设备已撤销授权。请重新配对。")
                        return
                    }
                    val reason = when {
                        !answered && body.opt("reason") == "windows-locked" -> "被控电脑已锁定，请在电脑上解锁 Windows 后重试"
                        fileOnly && !answered -> "Windows 未接受文件传输"
                        tcpOnly && !answered -> "Windows 未接受独立端口映射"
                        !answered -> directHostNoAnswer
                        fileOnly -> "Windows 已结束文件传输"
                        tcpOnly -> "Windows 已结束独立端口映射"
                        else -> "Windows 已结束连接"
                    }
                    reportDirectFailure(reason)
                    close(notifyPeer = false, reason = reason)
                }
            }
        } catch (_: Exception) {
            fail("远端连接信息无效")
        }
    }

    fun connectsTo(origin: String, peer: String) = this.origin == origin && this.peer == peer

    fun hasInputPermission(): Boolean = permittedInput

    fun isViewingOnly(): Boolean = !dataOnly && (viewOnlyOverride ||
        if (answered) !permittedInput && !permittedClipboard && !permittedFiles else requested.size == 1)

    fun establishedRememberedPermissions(): SessionPermissions? =
        boundAnswer?.takeIf { sessionEstablished && rememberedGrant && supportsSessionReconnect && !closed }
            ?.let { SessionPermissions.fromScopes(it.permissions) }

    private fun permittedLiveInput(): Boolean =
        permittedInput && !viewOnlyOverride && !pictureInPicture && pendingDisplaySwitch == null &&
            !screenModes.blocksInput && channelReady()

    fun canInput(): Boolean = !windowsLocked && permittedLiveInput()

    private fun updateSecureDesktop(locked: Boolean, canSignIn: Boolean) {
        val available = locked && canSignIn && rememberedGrant
        if (dataOnly || androidShareHost || windowsLocked == locked && windowsSignInAvailable == available) return
        windowsLocked = locked
        windowsSignInAvailable = available
        if (locked) closeHdrViewer() else scheduleHdrViewer()
        if (!locked) {
            waitingForWindowsSignIn = false
            main.removeCallbacks(windowsSignInTimeout)
        }
        if (locked) {
            physicalKeyboard.clear()
            discardMove()
            discardTrackpadHistory()
            resetHover()
            pointerButtons = 0
            releaseGamepad()
            invalidateViewingInk()
            files?.rejectPendingOffers()
        }
        clipboardRevision++
        clipboardImages?.refresh()
        files?.allow(permittedFiles && routeAllowed() && !windowsLocked)
        files?.refreshBrowse()
        refreshRemoteAppAccess()
        refreshScreenModeAccess()
        tcpMapping?.refresh()
        onSecureDesktopState(locked)
    }

    fun canEnterPictureInPicture(): Boolean = !dataOnly && sessionEstablished && channelReady() &&
        !offerInFlight && pendingDisplaySwitch == null && !screenModes.blocksInput

    fun setPictureInPicture(active: Boolean): Boolean {
        if (closed || active && !canEnterPictureInPicture()) return false
        if (pictureInPicture == active) return true
        if (active) invalidateViewingInk()
        pictureInPicture = active
        clipboardRevision++
        if (active) {
            releaseGamepad()
            physicalKeyboard.clear()
            discardMove()
            resetHover()
            pointerButtons = 0
            if (permittedInput && ((inputChannel?.bufferedAmount() ?: Long.MAX_VALUE) > maxInputBuffer ||
                !sendInputPacket(JSONObject().put("type", "release")))) {
                fail("无法释放远程输入，已结束连接")
                return false
            }
        }
        refreshRemoteAppAccess()
        refreshScreenModeAccess()
        clipboardImages?.refresh()
        files?.refreshBrowse()
        return true
    }

    fun updatePhysicalKeyMap(map: Map<String, String>) {
        physicalKeyboard.setOverrides(map)
    }

    fun sendPhysicalKey(source: PhysicalKeySource, code: String, down: Boolean, repeat: Boolean, remap: Boolean): Boolean =
        physicalKeyboard.handle(source, code, down, repeat, enabled = canInput(), remap = remap)

    fun releasePhysicalDevice(device: Int) {
        if (canInput()) physicalKeyboard.forgetDevice(device)
    }

    fun sendKeyCombo(codes: List<String>): Boolean {
        val ordered = normalizeChord(codes) ?: return false
        if (!canInput()) return false
        if (atomicKeyChords) {
            return sendInput(JSONObject().put("type", "chord").put("keys", JSONArray(ordered)))
        }
        val pressed = ArrayList<String>(ordered.size)
        for (code in ordered) {
            if (!sendInput(JSONObject().put("type", "key").put("code", code).put("down", true))) break
            pressed.add(code)
        }
        var released = true
        for (code in pressed.asReversed()) {
            if (!sendInput(JSONObject().put("type", "key").put("code", code).put("down", false))) released = false
        }
        if (!released && !closed && !sendInput(JSONObject().put("type", "release"))) {
            fail("键盘输入通道已断开")
        }
        return released && pressed.size == ordered.size
    }

    private fun channelReady(): Boolean =
        !closed && currentlyConnected && !recovering && routeAllowed() && inputChannel?.state() == DataChannel.State.OPEN

    private fun routeAllowed() = directPathVerified

    fun waitingForVideoText(): String? = if (!routeAllowed()) null else
        if (hdrSurface?.waitingForFirstFrame == true) "正在等待首个视频帧…"
        else if (usingRelay) "服务器中继已建立，正在等待画面…" else "UDP 直连已建立，正在等待画面…"

    private fun canShareViewingInk(): Boolean = channelReady() && sessionEstablished && !offerInFlight &&
        !pictureInPicture && pendingDisplaySwitch == null && lastInputDisplay.isNotEmpty() && isViewingOnly() &&
        boundAnswer?.permissions?.contains("view") == true && (!permittedInput || hostViewOnly == true)

    private fun sendViewingInk(message: JSONObject): Boolean = canShareViewingInk() &&
        (inputChannel?.bufferedAmount() ?: Long.MAX_VALUE) <=
        (if (message.opt("type") == "view-ink-end") maxInputBuffer else 16_384) && sendInputPacket(message)

    fun startViewingInk() {
        inkStartPending = true
        maybeStartViewingInk()
    }

    private fun maybeStartViewingInk() {
        if (!inkStartPending || !canShareViewingInk()) return
        inkStartPending = false
        viewingInk.start(lastInputDisplay, SystemClock.elapsedRealtime())
        inkBeforeStart?.let(viewingInk::update)
        inkBeforeStart = null
        scheduleViewingInk()
    }

    fun updateViewingInk(points: List<InkPoint>) {
        if (inkStartPending) inkBeforeStart = points
        viewingInk.update(points)
        if (!inkFlushScheduled) scheduleViewingInk()
    }

    fun stopViewingInk() {
        inkStartPending = false
        inkBeforeStart = null
        main.removeCallbacks(flushInk)
        inkFlushScheduled = false
        viewingInk.stop()
    }

    private fun invalidateViewingInk() {
        stopViewingInk()
        onInkStopped()
    }

    private fun scheduleViewingInk() {
        main.removeCallbacks(flushInk)
        inkFlushScheduled = false
        if (!canShareViewingInk()) return
        viewingInk.flush(SystemClock.elapsedRealtime())?.let { inkFlushScheduled = main.postDelayed(flushInk, it) }
    }

    private fun receiveViewingInk(message: JSONObject) {
        if (!canShareViewingInk()) return
        when (message.opt("type")) {
            "view-ink-ready" -> if (viewingInk.receiveReady(message, lastInputDisplay, SystemClock.elapsedRealtime())) {
                scheduleViewingInk()
            }
            "view-ink-stop" -> if (viewingInk.receiveStop(message)) invalidateViewingInk()
        }
    }

    private fun notifyHostViewMode(): Boolean {
        if (!channelReady() || !sessionEstablished || !permittedInput) {
            hostViewOnly = null
            return true
        }
        if (hostViewOnly == viewOnlyOverride) return true
        if (!sendInputPacket(JSONObject().put("type", "view-only-state").put("enabled", viewOnlyOverride))) {
            fail("无法同步观看模式，已结束连接")
            return false
        }
        hostViewOnly = viewOnlyOverride
        return true
    }

    private fun signalSessionReady() {
        val available = when {
            fileOnly -> canTransfer()
            tcpOnly -> routeAllowed() && currentlyConnected && !recovering && tcpMapping?.channelState() == DataChannel.State.OPEN
            else -> channelReady()
        }
        if (available && answered && !sessionEstablished && recoveryExpired()) {
            fail("自动重连超时，请从设备列表重新连接")
            return
        }
        if (fileOnly) {
            if (available != fileReady) {
                fileReady = available
                onFileReady(available)
            }
            main.removeCallbacks(fileChannelDeadline)
            if (!available && answered && currentlyConnected && !recovering) main.postDelayed(fileChannelDeadline, 10_000)
        }
        if (!sessionEstablished && answered && available) {
            sessionEstablished = true
            main.removeCallbacks(reconnectDeadline)
            main.removeCallbacks(desktopChannelDeadline)
            if (!dataOnly) {
                onReadyForQuality()
                if (hdrSurface != null && !androidShareHost && !windowsLocked && hdrQuality == null) {
                    val saved = identity.savedQuality(origin, peer)
                    if (saved.startupRequest() == null && directAvcDecoder(saved) != null) {
                        hdrQuality = saved
                        hdrWaitingForRoute = true
                    }
                }
            }
            if (tcpOnly) tcpMapping?.refresh()
        }
        if (hdrWaitingForRoute && hdrRouteReady()) requestHdrViewer()
        if (hdrRouteReady()) pendingStartupHdrOffer?.let {
            pendingStartupHdrOffer = null
            receiveHdrOffer(it)
        }
        if (tcpOnly) tcpMapping?.refresh()
        files?.refreshBrowse()
        if (!notifyHostViewMode()) return
        maybeStartViewingInk()
        refreshRemoteAppAccess()
        refreshScreenModeAccess()
        clipboardImages?.refresh()
        publishCursorPosition()
        if (!wirelessDisplayRequested && wirelessDisplaySpec != null && canInput()) {
            wirelessDisplayRequested = enterWirelessDisplay(
                wirelessDisplaySpec.first,
                wirelessDisplaySpec.second,
                wirelessDisplaySpec.third,
            )
        }
    }

    private fun onStandaloneFileState(state: DataChannel.State) {
        if (state == DataChannel.State.CLOSED) fail("文件通道已关闭")
        else signalSessionReady()
    }

    private fun onStandaloneTcpState(state: DataChannel.State) {
        if (state == DataChannel.State.CLOSED) fail("端口映射通道已关闭")
        else signalSessionReady()
    }

    private fun recoveryExpired(): Boolean = recoveryExpiresAt?.let { SystemClock.elapsedRealtime() >= it } == true

    fun setVideoQuality(quality: VideoQuality, privacyChanging: Boolean = false): Boolean {
        val channel = inputChannel ?: return false
        if (!channelReady() || pendingQuality != null || channel.bufferedAmount() > 32_768) return false
        if (quality.forHost(maxCustomBitrateKbps()) != quality) return false
        if (quality.activePreset != null && !supportsQualityPresets()) return false
        val body = quality.encodingLimits().put("type", "quality")
            .put("chroma444", quality.chroma444).put("hdr", quality.hdr)
        if (hdrSurface != null && !quality.chroma444) {
            val limit = if (quality.hdr) hdrDecoderName()?.let { main10HdrMaxHeight(it, quality) } else avcLimit(quality)
            if (limit != null) body.put("maxHeight", limit)
        }
        if (!channel.send(DataChannel.Buffer(ByteBuffer.wrap(body.toString().toByteArray(Charsets.UTF_8)), false))) {
            return false
        }
        pendingQuality = quality
        main.removeCallbacks(qualityTimeout)
        main.postDelayed(qualityTimeout, if (privacyChanging) 35_000 else 6_000)
        return true
    }

    fun maxCustomBitrateKbps(): Int? = boundAnswer?.maxCustomBitrateKbps
    fun supportsQualityPresets(): Boolean = boundAnswer?.qualityPresets == true
    fun startupQualityConfirmed(quality: VideoQuality): Boolean = restartCount == 0 &&
        !quality.chroma444 && quality.matchesStartupLimits(appliedStartupQuality, allowHdr = quality.hdr)

    private fun receiveQualityResult(message: JSONObject) {
        val quality = pendingQuality ?: return
        if (message.optInt("width", -1) != quality.width || message.optInt("height", -1) != quality.height ||
            message.optInt("fps", -1) != quality.fps || message.optInt("bitrateKbps", -1) != quality.activeBitrateKbps ||
            message.opt("preset") != quality.activePreset?.wireName ||
            message.optBoolean("chroma444", false) != quality.chroma444 ||
            message.optBoolean("hdr", false) != quality.hdr
        ) return
        val result = message.opt("ok") as? Boolean ?: message.opt("applied") as? Boolean ?: return
        val note = (message.opt("downgradeReason") as? String)?.trim()?.takeIf { it.isNotEmpty() && it.length <= 180 }
            ?: if (result && (quality.chroma444 || quality.hdr)) {
                val active = buildList {
                    if (quality.chroma444 && message.optBoolean("chroma444Active", false)) add("4:4:4 真彩")
                    if (quality.hdr && message.optBoolean("hdrActive", false)) add("HDR 10-bit")
                }
                val codec = (message.opt("codec") as? String)?.takeIf { it.length in 2..12 }
                if (active.isNotEmpty()) "${active.joinToString(" + ")}已生效${codec?.let { "（$it）" } ?: ""}" else null
            } else null
        pendingQuality = null
        main.removeCallbacks(qualityTimeout)
        if (result) {
            val nextHdr = quality.takeIf { it.hdr || (hdrSurface != null && directAvcDecoder(it) != null) }
            if (nextHdr != hdrQuality && (nextHdr == null || !continueHdrStream(message, changedDisplay = false))) {
                closeHdrViewer()
            }
            hdrQuality = nextHdr
        }
        onQualityResult(result, if (result && quality.hdr && hdrSurface != null && hdrDecoderName() != null) null else note)
        if (result && hdrQuality != null) requestHdrViewer()
    }

    private fun continueHdrStream(message: JSONObject, changedDisplay: Boolean): Boolean {
        val viewer = hdrViewer ?: return false
        val target = hdrSurface ?: return false
        if (hdrRequest == null || !hdrRouteReady() || message.opt("hdrRequest") != hdrRequest) return false
        hdrSourcePaused = false
        viewer.switchingSource()
        if (changedDisplay && target.active) {
            // Keep the last presented image until a new keyframe or an explicit SDR fallback.
            onHdrStatus(null)
        }
        main.removeCallbacks(hdrDeadline)
        main.removeCallbacks(hdrStartupDeadline)
        main.postDelayed(hdrDeadline, 5_000)
        return true
    }

    private fun hdrRouteReady(): Boolean =
        !closed && !dataOnly && !androidShareHost && !windowsLocked && sessionEstablished &&
            answered && !offerInFlight && !recovering && channelReady() && routeAllowed()

    private fun sendHdr(message: JSONObject): Boolean {
        val channel = inputChannel ?: return false
        if (!hdrRouteReady() || channel.bufferedAmount() > 32_768) return false
        val bytes = message.toString().toByteArray(Charsets.UTF_8)
        return bytes.size <= 105_000 && channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
    }

    fun nativeVideoFps(now: Long): Int? = hdrViewer?.framesPerSecond(now)

    private fun scheduleHdrViewer() {
        if (hdrQuality == null || hdrRequest != null || closed) return
        main.removeCallbacks(restartHdrViewer)
        main.post(restartHdrViewer)
    }

    private fun requestHdrViewer() {
        if (hdrQuality == null || hdrRequest != null || closed) return
        hdrWaitingForRoute = !hdrRouteReady()
        if (hdrWaitingForRoute) return
        val quality = hdrQuality ?: return
        val avc = !quality.hdr
        val decoder = hdrSurface?.let { if (avc) directAvcDecoder(quality) else hdrDecoderName() }
        if (decoder == null) {
            if (avc) return
            onHdrStatus("手机当前不支持 HDR10 显示或 Main 10 硬解")
            return
        }
        val request = randomId(16)
        val message = JSONObject().put("type", "hdr-media-start").put("request", request)
            .put("maxHeight", if (avc) avcLimit(quality) ?: return else main10HdrMaxHeight(decoder, quality))
        if (avc) message.put("avc", true)
        if (sendHdr(message)) {
            hdrRequest = request
            onHdrStatus(null)
            main.postDelayed(hdrDeadline, 7_000)
        } else if (!avc) {
            onHdrStatus("HDR 请求发送失败")
        }
    }

    private fun receiveHdrOffer(message: JSONObject) {
        val request = hdrRequest ?: return
        val target = hdrSurface ?: return
        if (hdrViewer != null || hdrQuality == null || message.opt("request") != request ||
            message.opt("relay") != usingRelay) return
        val sdp = (message.opt("sdp") as? String)?.takeIf { it.length in 1..96_000 } ?: return
        if (!hdrRouteReady()) {
            if (target.waitingForFirstFrame && pendingStartupHdrOffer == null) pendingStartupHdrOffer = message
            return
        }
        val quality = hdrQuality ?: return
        val avc = !quality.hdr
        val decoder = (if (avc) directAvcDecoder(quality) else hdrDecoderName())
            ?: return closeHdrViewer("手机当前无法使用 HDR10")
        val relay = if (usingRelay) relayIceServer ?: return closeHdrViewer("HDR 中继暂不可用") else null
        main.removeCallbacks(hdrDeadline)
        main.postDelayed(hdrDeadline, 15_000)
        target.prepare(onReady = { surface ->
            if (hdrRequest == request && hdrRouteReady()) {
                val viewer = runCatching { HdrViewerConnection(origin, relay, decoder, avc, hostPair, surface, main,
                    onAnswer = { answer ->
                        hdrRequest == request && sendHdr(JSONObject().put("type", "hdr-media-answer")
                            .put("request", request).put("sdp", answer))
                    },
                    onPresentation = { width, height ->
                        if (hdrRequest == request && hdrRouteReady() && !hdrSourcePaused) {
                            main.removeCallbacks(hdrDeadline)
                            main.removeCallbacks(hdrStartupDeadline)
                            hdrViewer?.rendered()
                            target.present()
                            val format = if (avc) "SDR · H.264" else "HDR 10-bit · HEVC Main 10"
                            onHdrStatus("$format · $width×$height")
                            sendHdr(JSONObject().put("type", "hdr-media-presented").put("request", request))
                        }
                    },
                    onFailure = {
                        if (hdrRequest == request) closeHdrViewer("HDR 播放失败")
                    }) }.getOrElse {
                    closeHdrViewer("HDR 解码器启动失败")
                    return@prepare
                }
                hdrViewer = viewer
                viewer.start(sdp, message.optInt("encodedWidth"), message.optInt("encodedHeight"))
            }
        }, onLost = {
            if (hdrRequest == request) closeHdrViewer("HDR 显示已中断")
        })
    }

    private fun closeHdrViewer(note: String? = null, notify: Boolean = true) {
        main.removeCallbacks(hdrDeadline)
        main.removeCallbacks(hdrStartupDeadline)
        main.removeCallbacks(restartHdrViewer)
        hdrWaitingForRoute = false
        hdrSourcePaused = false
        pendingStartupHdrOffer = null
        val request = hdrRequest
        hdrRequest = null
        hdrViewer?.close()
        hdrViewer = null
        hdrSurface?.clear()
        if (notify && request != null) sendHdr(JSONObject().put("type", "hdr-media-stop").put("request", request))
        onHdrStatus(if (hdrQuality?.hdr == false) null else note)
    }

    fun canUseClipboard(): Boolean = permittedClipboard && !windowsLocked && !isViewingOnly() && !pictureInPicture &&
        sessionEstablished && channelReady()

    fun sendClipboard(text: String): Boolean {
        val channel = inputChannel ?: return false
        if (text.length > maxClipboardText || !canUseClipboard() ||
            channel.bufferedAmount() > 32_768
        ) return false
        val bytes = JSONObject().put("type", "clipboard").put("text", text).toString().toByteArray(Charsets.UTF_8)
        return bytes.size <= maxClipboardMessage && channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
    }

    fun canSendClipboardImage() = clipboardImages?.ready() == true

    fun sendClipboardImage(uri: Uri) = clipboardImages?.sendImage(uri) == true

    fun refreshClipboardImages() { clipboardImages?.refresh() }

    fun switchDisplay(displayId: String): Boolean {
        val channel = inputChannel ?: return false
        if (!channelReady() || pictureInPicture || channel.bufferedAmount() > 32_768 || pendingDisplaySwitch != null || screenModes.blocksInput ||
            displayId == lastInputDisplay || displayId !in displayIds
        ) return false
        resetHover()
        discardMove()
        releaseGamepad()
        if (permittedInput && !sendInputPacket(JSONObject().put("type", "release"))) return false
        pointerButtons = 0
        invalidateViewingInk()
        val body = JSONObject().put("type", "switch-display").put("display", displayId)
        if (!sendInputPacket(body)) return false
        pendingDisplaySwitch = DisplaySwitch(displayId, lastInputDisplay, hostReportsDisplaySwitch)
        disableCursor()
        refreshRemoteAppAccess()
        refreshScreenModeAccess()
        main.postDelayed(displaySwitchTimeout, 9_000)
        return true
    }

    fun displayFrameReceived(width: Int, height: Int) {
        if (waitingForDisplayFrame) finishDisplaySwitch(DisplaySwitchEvent.COMPLETE)
        if (screenModeRouteAllowed()) screenModes.frameReceived(width, height)?.let(::screenModeUpdated)
    }

    private fun receiveDisplaySwitchResult(message: JSONObject) {
        val request = pendingDisplaySwitch ?: return
        if (waitingForDisplayFrame || message.opt("display") != request.target) return
        when (message.opt("ok")) {
            true -> if (lastInputDisplay == request.target) waitForDisplayFrame()
            false -> if (lastInputDisplay == request.previous) finishDisplaySwitch(DisplaySwitchEvent.REJECTED)
        }
    }

    private fun waitForDisplayFrame() {
        if (waitingForDisplayFrame) return
        waitingForDisplayFrame = true
        onDisplaySwitch(DisplaySwitchEvent.WAITING_FOR_FRAME)
    }

    private fun finishDisplaySwitch(event: DisplaySwitchEvent) {
        pendingDisplaySwitch = null
        waitingForDisplayFrame = false
        main.removeCallbacks(displaySwitchTimeout)
        refreshRemoteAppAccess()
        refreshScreenModeAccess()
        onDisplaySwitch(event)
        publishCursorPosition()
    }

    private fun screenModeRouteAllowed() = !fileOnly && sessionEstablished && rememberedGrant && permittedInput &&
        !offerInFlight && channelReady()

    private fun screenModeAllowed() = screenModeRouteAllowed() && !viewOnlyOverride && !pictureInPicture && pendingDisplaySwitch == null &&
        lastInputDisplay.isNotEmpty()

    fun remoteScreenModes(): ScreenModeCatalog? = screenModes.catalog.takeIf { screenModeAllowed() && !screenModes.blocksInput }

    fun changeScreenMode(choice: ScreenResolution): Boolean {
        val channel = inputChannel ?: return false
        val current = remoteScreenModes() ?: return false
        if (choice !in current.modes || choice == current.current || channel.bufferedAmount() > 32_768) return false
        discardMove()
        resetHover()
        if (!sendInputPacket(JSONObject().put("type", "release"))) return false
        pointerButtons = 0
        if (!screenModes.start(choice, lastInputDisplay, ::sendInputPacket)) return false
        main.postDelayed(screenModeTimeout, 15_000)
        screenModeUpdated(ScreenModeUpdate(ScreenModePhase.WAITING_FOR_HOST, choice))
        return true
    }

    private fun refreshScreenModeAccess() {
        if (!screenModeRouteAllowed()) {
            if (screenModeGateOpen || screenModes.changing || screenModes.catalog != null) resetScreenModeRoute()
            return
        }
        val available = screenModeAllowed() && (!screenModes.blocksInput || screenModes.changing)
        if (available == screenModeGateOpen) return
        screenModeGateOpen = available
        if (!screenModes.changing) screenModeRevision++
        main.removeCallbacks(screenModeQuery)
        if (available && !screenModes.changing) {
            screenModeQueryAttempts = 0
            screenModeReplied = false
            main.post(screenModeQuery)
        } else if (!available && !screenModes.changing) {
            val hadCatalog = screenModes.catalog != null
            screenModes.clearCatalog()
            if (hadCatalog) onScreenModeCatalogChanged()
        }
    }

    private fun resetScreenModeRoute() {
        screenModeGateOpen = false
        screenModeRevision++
        main.removeCallbacks(screenModeQuery)
        main.removeCallbacks(screenModeTimeout)
        val hadCatalog = screenModes.catalog != null
        screenModes.clearCatalog()
        val interrupted = screenModes.interrupt()
        if (hadCatalog && !closed) onScreenModeCatalogChanged()
        if (interrupted != null && !closed) screenModeUpdated(interrupted)
    }

    private fun receiveScreenModeMessage(message: JSONObject, size: Int) {
        if (!screenModeRouteAllowed() || (!screenModes.changing && (!screenModeAllowed() || screenModes.blocksInput))) return
        when (message.opt("type")) {
            "screen-mode-list" -> {
                val previous = screenModes.catalog
                if (!screenModes.catalogReceived(message, size, lastInputDisplay)) return
                screenModeReplied = true
                main.removeCallbacks(screenModeQuery)
                if (previous != screenModes.catalog) onScreenModeCatalogChanged()
            }
            "screen-mode-result" -> screenModes.resultReceived(message, size, lastInputDisplay)?.let(::screenModeUpdated)
        }
    }

    private fun screenModeUpdated(update: ScreenModeUpdate) {
        if (!screenModes.changing) {
            main.removeCallbacks(screenModeTimeout)
            if (viewOnlyOverride) screenModes.clearCatalog()
            if (update.phase == ScreenModePhase.COMPLETE) {
                closeHdrViewer()
                scheduleHdrViewer()
            }
        }
        refreshRemoteAppAccess()
        refreshScreenModeAccess()
        onScreenModeUpdate(update)
        publishCursorPosition()
    }

    private fun remoteAppAccess() = !fileOnly && sessionEstablished && !offerInFlight && canInput()

    fun remoteAppChoices(): List<RemoteApp>? = remoteApps.catalog.takeIf { remoteAppAccess() }

    fun launchRemoteApp(app: RemoteApp): Boolean {
        val channel = inputChannel ?: return false
        if (!remoteAppAccess() || channel.bufferedAmount() > 32_768) return false
        if (!remoteApps.start(app, SystemClock.elapsedRealtime(), ::sendInputPacket)) return false
        main.postDelayed(remoteAppTimeout, remoteAppTimeoutMillis)
        return true
    }

    private fun refreshRemoteAppAccess() {
        val available = remoteAppAccess()
        if (available == remoteAppGateOpen) return
        if (!available) {
            resetRemoteApps()
            return
        }
        remoteAppGateOpen = true
        remoteAppRevision++
        main.post(remoteAppCatalogPoll)
    }

    private fun resetRemoteApps() {
        remoteAppGateOpen = false
        remoteAppRevision++
        remoteAppCatalogAttempts = 0
        main.removeCallbacks(remoteAppCatalogPoll)
        main.removeCallbacks(remoteAppTimeout)
        if (remoteApps.reset()) onRemoteAppCatalogChanged()
    }

    private fun receiveRemoteAppMessage(message: JSONObject, size: Int) {
        if (!remoteAppAccess()) return
        when (message.opt("type")) {
            "remote-apps" -> if (remoteApps.receiveCatalog(message, size)) {
                main.removeCallbacks(remoteAppCatalogPoll)
                onRemoteAppCatalogChanged()
            }
            "remote-app-result" -> remoteApps.receiveResult(message, size, SystemClock.elapsedRealtime())?.let {
                main.removeCallbacks(remoteAppTimeout)
                onRemoteAppResult(it)
            }
        }
    }

    fun setPrivacy(enabled: Boolean): Boolean {
        val channel = inputChannel ?: return false
        if (!canInput() || channel.bufferedAmount() > 32_768) return false
        val body = JSONObject().put("type", "privacy").put("enabled", enabled)
        return sendInputPacket(body)
    }

    fun sendPowerAction(action: String): Boolean {
        val channel = inputChannel ?: return false
        if (!permittedLiveInput() || windowsLocked && action != "cad" ||
            action !in setOf("lock", "cad", "restart", "shutdown") || channel.bufferedAmount() > 32_768) return false
        val body = JSONObject().put("type", "power").put("action", action)
        return sendInputPacket(body)
    }

    fun canSignInToWindows(): Boolean = windowsLocked && windowsSignInAvailable && rememberedGrant &&
        permittedLiveInput() && !waitingForWindowsSignIn

    fun sendWindowsSignIn(password: String): Boolean {
        if (!validWindowsPassword(password) || !canSignInToWindows() ||
            (inputChannel?.bufferedAmount() ?: Long.MAX_VALUE) > 32_768) return false
        if (!sendInputPacket(JSONObject().put("type", "windows-sign-in").put("password", password))) return false
        waitingForWindowsSignIn = true
        main.removeCallbacks(windowsSignInTimeout)
        main.postDelayed(windowsSignInTimeout, 15_000)
        return true
    }

    private fun receiveHostInfo(message: JSONObject) {
        val arr = message.optJSONArray("macs") ?: return
        val macs = ArrayList<String>(minOf(arr.length(), 6))
        for (i in 0 until minOf(arr.length(), 6)) {
            WakeOnLan.normalizeMac(arr.optString(i))?.let(macs::add)
        }
        if (macs.isNotEmpty()) onHostMacs(macs)
    }

    private fun receiveHostVideo(message: JSONObject) {
        val now = SystemClock.elapsedRealtime()
        if (lastHostVideoAt?.let { now - it < 500L } == true) return
        fun wholeNumber(key: String): Int? {
            val value = (message.opt(key) as? Number)?.toDouble() ?: return null
            return value.takeIf { it in 0.0..1000.0 && it % 1.0 == 0.0 }?.toInt()
        }
        val summary = hostVideoSummary(
            wholeNumber("captureFps"), wholeNumber("encodeFps"), wholeNumber("sendFps"),
            wholeNumber("encodeMs"), wholeNumber("sendQueueMs"), message.opt("limitation") as? String,
        ) ?: return
        lastHostVideoAt = now
        onHostVideo(summary)
    }

    private fun clearHostVideo() {
        if (lastHostVideoAt == null) return
        lastHostVideoAt = null
        onHostVideo(null)
    }

    private fun receiveDisplays(message: JSONObject) {
        val current = message.opt("current") as? String ?: return
        val arr = message.optJSONArray("displays") ?: return
        val list = ArrayList<RemoteDisplay>(minOf(arr.length(), 16))
        val ids = LinkedHashSet<String>()
        for (i in 0 until minOf(arr.length(), 16)) {
            val item = arr.optJSONObject(i) ?: continue
            val id = (item.opt("id") as? String)?.takeIf { it.length <= 64 && it.isNotBlank() } ?: continue
            if (!ids.add(id)) continue
            val label = item.optString("label", "显示器 ${i + 1}").filterNot(Char::isISOControl).take(48)
            val scale = (item.opt("scaleFactor") as? Number)?.toFloat()
                ?.takeIf { it.isFinite() && it in 0.5f..4f } ?: 1f
            list.add(RemoteDisplay(id, label, item.optInt("width", 0), item.optInt("height", 0), scale))
        }
        if (current !in ids) return
        val changedDisplay = lastInputDisplay.isNotEmpty() && current != lastInputDisplay
        if (changedDisplay) {
            if (!continueHdrStream(message, changedDisplay = true)) closeHdrViewer()
            disableCursor()
            invalidateViewingInk()
            resetHover()
            discardMove()
            if (canInput()) sendInput(JSONObject().put("type", "release"))
            resetScreenModeRoute()
        }
        lastInputDisplay = current
        if (changedDisplay) scheduleHdrViewer()
        maybeStartViewingInk()
        displayIds = ids
        hostReportsDisplaySwitch = message.opt("switchResult") == true
        onDisplays(current, list)
        val pending = pendingDisplaySwitch
        if (pending != null && !pending.expectsResult && current == pending.target) waitForDisplayFrame()
        refreshScreenModeAccess()
    }

    private fun receiveCursorState(message: JSONObject) {
        if (!answered || boundAnswer?.cursorOverlay != true) return
        val state = CursorState.parse(message) ?: return
        if (!cursorState.enableOrDisable(state, lastInputDisplay)) return
        lastCursorPosition = null
        hasCursorSample = false
        lastCursorOffScreen = false
        lastCursorHintShape = CursorShape.ARROW
        lastCursorHintBitmapId = null
        onCursorBitmap(null)
        onCursorEnabled(state.enabled)
        cursorState.takeEarly(SystemClock.elapsedRealtime())?.let(::showCursorPosition)
    }

    private fun receiveCursorBitmap(message: JSONObject) {
        if (!answered || boundAnswer?.cursorOverlay != true) return
        val packet = CursorBitmapPacket.parse(message) ?: return
        if (!cursorState.acceptBitmap(packet)) return
        onCursorBitmap(packet)
    }

    private fun disableCursor() {
        val wasActive = cursorState.active
        cursorState.reset()
        onCursorBitmap(null)
        if (wasActive) onCursorEnabled(false)
        pendingCursorDatagram.set(null)
        lastCursorPosition = null
        hasCursorSample = false
        lastCursorOffScreen = false
        lastCursorHintShape = CursorShape.ARROW
        lastCursorHintBitmapId = null
    }

    private fun showCursorPosition(sample: CursorDatagram) {
        hasCursorSample = true
        val position = sample.position
        lastCursorPosition = position
        if (position != null) {
            lastCursorOffScreen = false
            lastCursorHintShape = position.shape
            lastCursorHintBitmapId = position.bitmapId
        } else if (sample.offScreen) {
            lastCursorOffScreen = true
            lastCursorHintShape = sample.hintShape
            if (sample.hintBitmapId != null) lastCursorHintBitmapId = sample.hintBitmapId
        } else {
            lastCursorOffScreen = false
            lastCursorHintBitmapId = null
        }
        publishCursorPosition()
    }

    private fun publishCursorPosition() {
        if (!cursorState.active) return
        val ready = channelReady() && pendingDisplaySwitch == null && !screenModes.blocksInput
        if (!ready) {
            onCursorPosition(null)
            return
        }
        if (!hasCursorSample) {
            onCursorOffScreen(lastCursorHintShape, lastCursorHintBitmapId)
            return
        }
        val position = lastCursorPosition
        when {
            position != null -> onCursorPosition(position)
            lastCursorOffScreen -> onCursorOffScreen(lastCursorHintShape, lastCursorHintBitmapId)
            else -> onCursorPosition(null)
        }
    }

    private fun onCursorChannel(channel: DataChannel) {
        if (closed || boundAnswer?.cursorOverlay != true || cursorChannelAdopted) {
            channel.close()
            channel.dispose()
            return
        }
        cursorChannelAdopted = true
        cursorChannel = channel
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit

            override fun onStateChange() = post {
                if (cursorChannel === channel && channel.state() == DataChannel.State.CLOSED) disableCursor()
            }

            override fun onMessage(buffer: DataChannel.Buffer) {
                val size = buffer.data.remaining()
                if (buffer.binary || size !in 1..CursorDatagram.maxBytes) return
                val bytes = ByteArray(size).also { buffer.data.get(it) }
                val update = runCatching { CursorDatagram.parse(JSONObject(bytes.toString(Charsets.UTF_8))) }.getOrNull() ?: return
                while (true) {
                    val previous = pendingCursorDatagram.get()
                    if (previous != null && (previous.epoch > update.epoch ||
                        previous.epoch == update.epoch && previous.sequence >= update.sequence)) return
                    if (!pendingCursorDatagram.compareAndSet(previous, update)) continue
                    if (previous == null) post {
                        val latest = pendingCursorDatagram.getAndSet(null) ?: return@post
                        if (cursorChannel === channel && cursorState.accept(latest, SystemClock.elapsedRealtime())) {
                            showCursorPosition(latest)
                        }
                    }
                    return
                }
            }
        })
    }

    fun sendHover(x: Float, y: Float): Boolean {
        if (!canInput() || x !in 0f..1f || y !in 0f..1f) return false
        if ((hasRelativeMove() || trackpadHistory.active) && !sendMovesBeforeInput()) return false
        val channel = motionChannel
        if (!motionSupported || channel?.state() != DataChannel.State.OPEN || pointerButtons != 0) {
            return sendInput(JSONObject().put("type", "move").put("x", x).put("y", y))
        }
        latestHover = x to y
        hoverAnchor = latestHover
        scheduleHover()
        return true
    }

    private fun scheduleHover() {
        main.removeCallbacks(scheduledHover)
        val next = if (motionFenceAt != 0L) motionFenceAt + motionFenceTimeoutMillis else lastHoverAt + moveIntervalMillis
        if (next > SystemClock.uptimeMillis()) main.postAtTime(scheduledHover, next) else flushHover()
    }

    private fun flushHover() {
        val (x, y) = latestHover ?: return
        if (!canInput() || pointerButtons != 0) {
            resetHover()
            return
        }
        val channel = motionChannel
        val now = SystemClock.uptimeMillis()
        if (channel?.state() != DataChannel.State.OPEN || motionEpoch == Int.MAX_VALUE ||
            (motionFenceAt != 0L && now - motionFenceAt >= motionFenceTimeoutMillis)) {
            sendInput(JSONObject().put("type", "move").put("x", x).put("y", y))
            return
        }
        if (motionSequence == Int.MAX_VALUE) motionReady = false
        if (!motionReady) {
            if (motionFenceAt != 0L) {
                scheduleHover()
                return
            }
            if (!sendMovesBeforeInput()) return
            val control = inputChannel ?: return
            // Move immediately on the ordered channel before arming unordered hover.
            if (control.bufferedAmount() > maxMoveBuffer ||
                !sendInputPacket(JSONObject().put("type", "move").put("x", x).put("y", y))) {
                main.postDelayed(scheduledHover, moveIntervalMillis)
                return
            }
            latestHover = null
            lastHoverAt = now
            if (sendInputPacket(JSONObject().put("type", "motion-fence").put("epoch", motionEpoch + 1))) {
                motionEpoch++
                motionSequence = 0
                motionFenceAt = now
            }
            return
        }
        if (channel.bufferedAmount() > maxMoveBuffer) {
            main.postDelayed(scheduledHover, moveIntervalMillis)
            return
        }
        latestHover = null
        lastHoverAt = now
        val data = JSONObject().put("epoch", motionEpoch).put("seq", ++motionSequence).put("x", x).put("y", y)
            .toString().toByteArray(Charsets.UTF_8)
        if (!channel.send(DataChannel.Buffer(ByteBuffer.wrap(data), false))) {
            sendInput(JSONObject().put("type", "move").put("x", x).put("y", y))
        }
    }

    private fun resetHover() {
        latestHover = null
        hoverAnchor = null
        main.removeCallbacks(scheduledHover)
        motionReady = false
        motionFenceAt = 0
    }

    fun sendTouchPointerPosition(x: Float, y: Float): Boolean =
        sendInput(JSONObject().put("type", "move").put("x", x.toDouble()).put("y", y.toDouble()), touchPointerIntervalMillis)

    fun sendInput(message: JSONObject): Boolean = sendInput(message, moveIntervalMillis)

    private fun sendInput(message: JSONObject, absoluteMoveInterval: Long): Boolean {
        val channel = inputChannel ?: return false
        if (!canInput()) return false
        val type = message.optString("type")
        // A relative action has no absolute coordinates of its own. Hand off the
        // last hover location reliably before applying relative input.
        val anchor = hoverAnchor?.takeIf { pointerButtons == 0 && type in relativePointerActions }
        if (type !in keyboardInputTypes) resetHover()
        if (anchor != null) {
            if (!sendMovesBeforeInput()) return false
            pendingMove = JSONObject().put("type", "move").put("x", anchor.first).put("y", anchor.second)
            if (!sendMovesBeforeInput()) return false
        }
        if (type == "move") {
            // Commit fast relative motion before an absolute target can replace its position.
            if ((hasRelativeMove() || trackpadHistory.active) && !sendMovesBeforeInput()) return false
            pendingMove = message
            scheduleMove(absoluteMoveInterval)
            return true
        }
        if (type == "relmove" || type == "trackmove") {
            if (pendingMove != null && !sendMovesBeforeInput()) return false
            val step = TrackpadStep(message.optInt("dx", 0), message.optInt("dy", 0))
            if (!pendingRelativeMoves.append(step, type == "trackmove" && preciseTrackpad)) {
                fail("输入通道拥塞，已断开连接")
                return false
            }
            scheduleMove()
            return true
        }
        if (type == "release") discardMove() else if (!sendMovesBeforeInput()) return false
        if (channel.bufferedAmount() > maxInputBuffer || !sendInputPacket(message)) {
            fail("输入通道拥塞，已断开连接")
            return false
        }
        if (type == "release") pointerButtons = 0
        if (type == "button" || type == "relbutton") {
            val button = message.optInt("button", -1)
            if (button in 0..2) {
                val mask = 1 shl button
                pointerButtons = if (message.optBoolean("down")) pointerButtons or mask else pointerButtons and mask.inv()
            }
        }
        return true
    }

    private fun discardMove() {
        pendingMove = null
        pendingRelativeMoves.clear()
        main.removeCallbacks(scheduledMove)
        discardTrackpadHistory()
    }

    private fun hasRelativeMove() = pendingRelativeMoves.hasMoves

    private fun scheduleMove(interval: Long = moveIntervalMillis) {
        main.removeCallbacks(scheduledMove)
        if (pendingMove == null && !hasRelativeMove()) return
        val wait = lastMoveAt + interval - SystemClock.uptimeMillis()
        if (wait > 0) main.postDelayed(scheduledMove, wait) else sendPendingMove()
    }

    private fun sendPendingMove() {
        if (!canInput()) {
            discardMove()
            return
        }
        lastMoveAt = SystemClock.uptimeMillis()
        while (pendingMove != null || hasRelativeMove()) {
            if (!flushMove(maxMoveBuffer)) {
                main.removeCallbacks(scheduledMove)
                main.postDelayed(scheduledMove, moveIntervalMillis)
                return
            }
        }
    }

    private fun sendMovesBeforeInput(): Boolean {
        while (pendingMove != null || hasRelativeMove()) {
            if (!flushMove(maxInputBuffer)) {
                fail("输入通道拥塞，已断开连接")
                return false
            }
        }
        main.removeCallbacks(scheduledMove)
        return finishTrackpadMotion()
    }

    private fun flushMove(bufferLimit: Long): Boolean {
        val move = pendingMove
        if (move == null && !hasRelativeMove()) return true
        val channel = inputChannel ?: return false
        if (channel.bufferedAmount() > bufferLimit) return false
        if (move != null) {
            if (!sendInputPacket(move)) return false
            pendingMove = null
        } else {
            val next = pendingRelativeMoves.peek() ?: return true
            val type = if (next.preciseTrackpad) "trackmove" else "relmove"
            if (!sendTrackpadStep(next.step, type)) return false
            pendingRelativeMoves.consume(next)
        }
        lastMoveAt = SystemClock.uptimeMillis()
        return true
    }

    fun finishTouchpadGesture() {
        if ((pendingMove != null || fastTrackpadSupported) && canInput() && pointerButtons == 0) sendMovesBeforeInput()
    }

    private fun finishTrackpadMotion(): Boolean {
        if (!trackpadHistory.active) return true
        val channel = inputChannel
        if (channel == null || channel.bufferedAmount() > maxInputBuffer ||
            !sendInputPacket(trackpadPacket("trackpad-commit"))) {
            fail("输入通道拥塞，已断开连接")
            return false
        }
        discardTrackpadHistory()
        return true
    }

    private fun discardTrackpadHistory() {
        trackpadHistory.discard()
        main.removeCallbacks(trackpadIdle)
    }

    private fun sendTrackpadStep(step: TrackpadStep, type: String): Boolean {
        val motion = motionChannel
        if (!fastTrackpadSupported || type != "trackmove" || pointerButtons != 0 ||
            motion?.state() != DataChannel.State.OPEN || trackpadHistory.epoch == Int.MAX_VALUE) {
            return finishTrackpadMotion() && sendTrackpadMove(step, type)
        }
        if (trackpadHistory.pending.size == TrackpadHistory.limit && !finishTrackpadMotion()) return false
        if (!trackpadHistory.active) {
            // The first step must reach the host even when motion overtakes its begin marker.
            if (!sendTrackpadMove(step, type)) return false
            if (!sendInputPacket(JSONObject().put("type", "trackpad-begin").put("epoch", trackpadHistory.epoch + 1))) return true
            trackpadHistory.begin()
        } else {
            trackpadHistory.add(step)
            if (motion.bufferedAmount() <= maxMoveBuffer) {
                val data = trackpadPacket("trackpad").toString().toByteArray(Charsets.UTF_8)
                if (!motion.send(DataChannel.Buffer(ByteBuffer.wrap(data), false))) return finishTrackpadMotion()
            }
        }
        main.removeCallbacks(trackpadIdle)
        main.postDelayed(trackpadIdle, trackpadIdleMillis)
        return true
    }

    private fun sendTrackpadMove(step: TrackpadStep, type: String): Boolean =
        sendInputPacket(JSONObject().put("type", type).put("dx", step.dx).put("dy", step.dy))

    private fun trackpadPacket(type: String): JSONObject = JSONObject()
        .put("type", type).put("epoch", trackpadHistory.epoch).put("first", trackpadHistory.first)
        .put("moves", JSONArray().apply {
            trackpadHistory.pending.forEach { step -> put(JSONArray().put(step.dx).put(step.dy)) }
        })

    private fun sendInputPacket(message: JSONObject): Boolean {
        if (message.optString("type") == "release") physicalKeyboard.clear()
        val channel = inputChannel ?: return false
        val bytes = message.toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > 8_192) return false
        return channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
    }

    private fun sendTimingPing() {
        val channel = inputChannel ?: return
        if (!channelReady() || channel.bufferedAmount() > maxMoveBuffer) return
        val now = SystemClock.elapsedRealtime()
        if (pingSentAt != 0L && now - pingSentAt < 4_000) return
        if (pingSentAt != 0L) inputRtt = null
        val next = if (pingNonce == Int.MAX_VALUE) 1 else pingNonce + 1
        val event = JSONObject().put("type", "latency-ping").put("nonce", next)
        if (sendInputPacket(event)) {
            pingNonce = next
            pingSentAt = now
        }
    }

    private fun receiveTimingPong(message: JSONObject) {
        if (pingSentAt == 0L || message.opt("nonce") != pingNonce) return
        inputRttAt = SystemClock.elapsedRealtime()
        inputRtt = (inputRttAt - pingSentAt).takeIf { it in 0..4_000 }
        pingSentAt = 0
    }

    fun isHostOutputMuteAvailable(): Boolean = hostOutputMuteAvailable && canInput() && channelReady()
    fun isHostOutputMuted(): Boolean = hostOutputMuteActive

    fun toggleHostOutputMute(): Boolean {
        if (!isHostOutputMuteAvailable() || hostOutputMuteRequestId != null) return false
        val request = randomInkRequest()
        val packet = JSONObject().put("type", "host-output-mute").put("v", 1)
            .put("request", request).put("muted", !hostOutputMuteActive)
        if (!sendInputPacket(packet)) return false
        hostOutputMuteRequestId = request
        main.removeCallbacks(hostOutputMuteTimeout)
        main.postDelayed(hostOutputMuteTimeout, 5_500L)
        return true
    }

    private fun receiveHostOutputMuteState(message: JSONObject) {
        if (message.optInt("v", 0) != 1) return
        val available = message.opt("available") as? Boolean ?: return
        val muted = message.opt("muted") as? Boolean ?: return
        var feedback: String? = null
        if (message.has("request")) {
            val req = message.optString("request", "")
            val ok = message.opt("ok") as? Boolean ?: return
            if (req != hostOutputMuteRequestId) return
            hostOutputMuteRequestId = null
            main.removeCallbacks(hostOutputMuteTimeout)
            if (!ok) feedback = "被控电脑无法更改静音"
        }
        hostOutputMuteAvailable = available
        hostOutputMuteActive = muted
        when (message.optString("reason", "")) {
            "audio-lost" -> feedback = "静音后被控电脑检测不到系统声音，已恢复输出"
            "device-change" -> feedback = "被控电脑的输出设备已切换"
            "restore-failed" -> feedback = "被控电脑无法恢复声音，请检查 Windows 声音设置"
        }
        onHostOutputMuteChanged(available, muted, feedback)
    }

    private fun clearHostOutputMuteState() {
        hostOutputMuteRequestId = null
        main.removeCallbacks(hostOutputMuteTimeout)
        if (hostOutputMuteAvailable || hostOutputMuteActive) {
            hostOutputMuteAvailable = false
            hostOutputMuteActive = false
            onHostOutputMuteChanged(false, false, null)
        }
    }

    fun tcpMappingState(): TcpMappingState? = tcpMapping?.takeIf { it.isAvailable() }?.currentState()
    fun startTcpMappingListener(mappingId: String, port: Int = 0): Int? = tcpMapping?.startListener(mappingId, port)
    fun stopTcpMappingListener(mappingId: String) { tcpMapping?.stopListener(mappingId) }

    fun virtualDisplayStateSnapshot(): JSONObject? = virtualDisplayState

    fun queryVirtualDisplays(): Boolean =
        canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "virtual-display-query").put("v", 1))

    fun createVirtualDisplay(width: Int, height: Int, hz: Int): Boolean =
        canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "virtual-display-create").put("v", 1)
            .put("width", width).put("height", height).put("hz", hz))

    fun removeVirtualDisplay(slot: Int): Boolean =
        canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "virtual-display-remove").put("v", 1)
            .put("slot", slot))

    fun enterSuperScreen(width: Int, height: Int, hz: Int, takeover: Boolean): Boolean =
        canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "super-screen-enter").put("v", 1)
            .put("width", width).put("height", height).put("hz", hz).put("takeover", takeover))

    fun exitSuperScreen(): Boolean =
        canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "super-screen-exit").put("v", 1))

    fun enterWirelessDisplay(width: Int, height: Int, hz: Int = 60): Boolean {
        val w = (width.coerceIn(640, 3840) and -2)
        val h = (height.coerceIn(480, 3840) and -2)
        return canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "wireless-display-enter").put("v", 1)
            .put("width", w).put("height", h).put("hz", hz))
    }

    fun exitWirelessDisplay(): Boolean =
        canInput() && channelReady() && sendInputPacket(JSONObject().put("type", "wireless-display-exit").put("v", 1))

    fun sendGamepadState(state: GamepadState): Boolean {
        if (state == GamepadState.NEUTRAL) return releaseGamepadState()
        if (!canInput() || closed) return false
        gamepadHeld = state
        main.removeCallbacks(keepGamepadState)
        main.postDelayed(keepGamepadState, 100)
        return sendGamepadFrame(state)
    }

    private fun sendGamepadFrame(state: GamepadState): Boolean {
        val channel = gamepadChannel ?: return false
        if (closed || channel.state() != DataChannel.State.OPEN || channel.bufferedAmount() > 4096) return false
        gamepadSeq += 1u
        val frame = state.encode(gamepadSeq.toInt())
        return channel.send(DataChannel.Buffer(ByteBuffer.wrap(frame), true))
    }

    private fun releaseGamepadState(): Boolean {
        main.removeCallbacks(keepGamepadState)
        val held = gamepadHeld != GamepadState.NEUTRAL
        gamepadHeld = GamepadState.NEUTRAL
        if (closed || !held) return false
        val sent = runCatching { sendGamepadFrame(GamepadState.NEUTRAL) }.getOrDefault(false)
        if (!channelReady()) return sent
        if (!sent) gamepadSeq += 1u
        val reliable = runCatching {
            sendInputPacket(JSONObject().put("type", "gamepad-release").put("v", 1).put("seq", gamepadSeq.toLong()))
        }.getOrDefault(false)
        return sent || reliable
    }

    fun releaseGamepad() { releaseGamepadState() }

    fun canTransfer() = networkHandoff == null && routeAllowed() && files?.available() == true &&
        !windowsLocked && !isViewingOnly() && (!fileOnly || answered && currentlyConnected && !recovering)

    private fun fileBrowseTransportReady() = !closed && sessionEstablished && answered && currentlyConnected &&
        !recovering && !offerInFlight && networkHandoff == null && routeAllowed() &&
        permittedFiles && !windowsLocked && !isViewingOnly() && !pictureInPicture

    fun canBrowseFiles() = canTransfer() && fileBrowseTransportReady() && files?.browseReady() == true

    fun canPreviewRemoteFile() = canBrowseFiles() && files?.previewReady() == true

    fun previewRemoteFile(entry: RemoteFileEntry, update: (RemotePreviewUpdate) -> Unit): Boolean =
        canPreviewRemoteFile() && files?.previewRemoteFile(entry, update) == true

    fun closeRemotePreview() { files?.closePreview() }

    fun cancelRemoteBrowse() { files?.cancelBrowse() }

    fun browseFiles(folder: String, filter: RemoteFileFilter, offset: Int, complete: (RemoteFilePage?) -> Unit) {
        if (!canBrowseFiles() || files == null) complete(null)
        else files.browseList(folder, filter, offset, complete)
    }

    fun requestRemoteFile(entry: RemoteFileEntry, complete: (Boolean) -> Unit) {
        if (!canBrowseFiles() || files == null) complete(false)
        else files.browseDownload(entry, complete)
    }
    fun canChooseUpload() = canTransfer() && files?.canChooseUpload() == true
    fun chooseUploads(uris: Sequence<Uri?>) {
        if (canTransfer()) files?.chooseUploads(uris)
    }
    fun chooseDownload(offer: FileOffer, uri: Uri?) { files?.save(offer, uri.takeIf { canTransfer() }) }
    fun folderReady() = canTransfer() && files?.folderReady() == true
    fun folderBusy() = files?.folderBusy() == true
    fun cancelFolder() { files?.cancelFolder() }
    fun canChooseFolder() = canTransfer() && files?.canChooseFolder() == true
    fun beginFolderChoice() = canTransfer() && files?.beginFolderChoice() == true
    fun chooseFolder(uri: Uri?) { files?.chooseFolder(uri.takeIf { canTransfer() }) }
    fun chooseFolderDestination(offer: FolderOffer, uri: Uri?) {
        files?.chooseFolderDestination(offer, uri.takeIf { canTransfer() })
    }

    fun close(notifyPeer: Boolean = true, reason: String = "已断开") {
        main.removeCallbacks(windowsSignInTimeout)
        if (closed) return
        closeHdrViewer(notify = notifyPeer)
        try {
            try {
                invalidateViewingInk()
                releaseGamepad()
                physicalKeyboard.clear()
                discardMove()
                if (inputChannel != null && canInput() && inputChannel.bufferedAmount() <= maxInputBuffer) {
                    val release = """{"type":"release"}""".toByteArray(Charsets.UTF_8)
                    inputChannel.send(DataChannel.Buffer(ByteBuffer.wrap(release), false))
                }
            } finally {
                closed = true
                main.removeCallbacksAndMessages(null)
                pairingSecret?.fill(0)
                if (notifyPeer && initialOfferSent && signaling.ready) runCatching {
                    signaling.relay(peer, "close", id, JSONObject())
                }
            }
            disableCursor()
            resetRemoteApps()
            resetScreenModeRoute()
            clearPendingVerifiedFrame()
            video?.removeSink(guardedRenderer)
            video = null
            audio = null
            inputChannel?.run {
                unregisterObserver()
                close()
                dispose()
            }
            files?.close()
            motionChannel?.run {
                close()
                dispose()
            }
            motionChannel = null
            cursorChannel?.run { unregisterObserver(); close(); dispose() }
            cursorChannel = null
            clipboardImages?.close()
            tcpMapping?.close()
            gamepadChannel?.run {
                close()
                dispose()
            }
            clearHostOutputMuteState()
            androidAudioReceiver?.close()
            androidAudioReceiver = null
            androidAudioChannel?.run { unregisterObserver(); close(); dispose() }
            androidAudioChannel = null
            if (fileReady) {
                fileReady = false
                onFileReady(false)
            }
        } finally {
            try {
                try {
                    connection.close()
                } finally {
                    connection.dispose()
                }
            } finally {
                ended(reason)
            }
        }
    }

    private fun fail(message: String) {
        try {
            reportDirectFailure(message)
        } finally {
            close(reason = message)
        }
    }

    private fun reportDirectFailure(message: String) {
        if (closed || (directPathVerified && sessionEstablished && !recovering && requiredChannelState() == DataChannel.State.OPEN)) return
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(id.toByteArray(Charsets.UTF_8))
        val code = digest.take(6).joinToString("") { "%02x".format(it) }
        val answer = if (descriptionApplied) "已确认仅 UDP 直连" else "未完成会话协商"
        onDirectFailure("$message\n会话对照码 · $code\nICE 轮次 · $restartCount · $answer\n\n" +
            describeIceStage() + "\n\n" + (lastDirectProbe ?: "尚无 ICE 探测数据"))
    }

    private fun makeOffer(restart: Boolean) {
        offerInFlight = true
        offerSent = false
        restarting = restart
        val constraints = MediaConstraints()
        if (restart) constraints.mandatory.add(MediaConstraints.KeyValuePair("IceRestart", "true"))
        val callbacks = object : SdpCallback() {
            override fun onCreateSuccess(description: SessionDescription) = post {
                val videoSdp = if (dataOnly) description.description
                    else tuneVideoSdp(
                        description.description,
                        omitStartBitrate = omitStartBitrateHint,
                        disableH265 = shouldDisableH265ForDevice(Build.BRAND ?: "", Build.MODEL ?: ""),
                    )
                val tunedSdp = directUdpSdp(videoSdp, usingRelay)
                tunedSdp.lineSequence().filter { it.startsWith("a=candidate:") }.forEach {
                    localUdpObserved = true
                    rememberPublicIpv6(it.substring(2), localPublicIpv6)
                }
                val tuned = SessionDescription(description.type, tunedSdp)
                verifyMediaSections(tunedSdp)
                AnswerBinding.fingerprints(tunedSdp)
                connection.setLocalDescription(object : SdpCallback() {
                    override fun onSetSuccess() = post {
                        val body = JSONObject().put("sdp", tunedSdp)
                            .put("permissions", JSONArray(requested))
                            .put("issuedAt", System.currentTimeMillis())
                            .put("directOnly", !usingRelay)
                        if (!restart && !dataOnly) body.put("fastSignaling", signaling.fastSignaling)
                        if (!restart && deviceLogin != null) {
                            body.put("loginId", deviceLogin.id).put("loginChallenge", deviceLogin.challenge)
                        }
                        if (!restart && allowRelayFallback && !dataOnly && !requireAndroidShare) body.put("relayFallback", true)
                        if (separateAudio) body.put("separateAudio", true)
                        if (!dataOnly && "view" in requested) body.put("cursorOverlay", true)
                        if (restart) {
                            body.put("restart", true)
                            body.put("turn", usingRelay)
                        } else if (pairingSecret != null) {
                            body.put("proof", pairProof(pairingSecret, identity.id, peer, id))
                        } else if (!dataOnly && !requireAndroidShare && peerWasPinned && "view" in requested) {
                            val quality = identity.savedQuality(origin, peer)
                            val decoder = if (quality.hdr && !quality.chroma444 && hdrSurface != null) hdrDecoderName() else null
                            if (decoder != null) {
                                val request = randomId(16)
                                offeredStartupHdr = request
                                body.put("initialHdr", JSONObject().put("request", request)
                                    .put("maxHeight", main10HdrMaxHeight(decoder, quality)))
                            }
                            quality.startupRequest(allowHdr = decoder != null)?.let {
                                offeredStartupQuality = quality
                                body.put("initialQuality", it)
                            }
                            if (wirelessDisplaySpec == null) {
                                identity.savedPreferredDisplay(origin, peer)?.let {
                                    body.put("preferredDisplay", it)
                                }
                            }
                        }
                        if (!restart && recoverFrom != null) body.put("recoverFrom", recoverFrom)
                        check(signaling.relay(peer, "offer", id, body))
                        offerSent = true
                        initialOfferSent = true
                        outgoingCandidates.forEach { signaling.relay(peer, "candidate", id, it) }
                        outgoingCandidates.clear()
                    }
                }, tuned)
            }
        }
        connection.createOffer(callbacks, constraints)
    }

    private fun applyAnswer(body: JSONObject) {
        if (!offerInFlight || processingAnswer || !offerSent || body.optBoolean("restart") != restarting) return
        val receivedAt = body.optLong("issuedAt", 0)
        require(receivedAt in (System.currentTimeMillis() - 65_000)..(System.currentTimeMillis() + 60_000))
        if (receivedAt <= lastAnswerAt) return
        if (body.opt("directOnly") != !usingRelay || (usingRelay && body.opt("turn") != true)) {
            fail("电脑返回的连接方式与本次协商不符。")
            return
        }
        val signedSdp = body.getString("sdp")
        val audioSeparated = confirmedSeparateAudio(separateAudio, body.opt("separateAudio"), signedSdp)
        val description = directUdpSdp(signedSdp, usingRelay)
        verifyMediaSections(description)
        description.lineSequence().filter { it.startsWith("a=candidate:") }.forEach {
            remoteUdpObserved = true
            rememberPublicIpv6(it.substring(2), remotePublicIpv6)
        }
        val permissions = body.getJSONArray("permissions")
        require(permissions.length() in 1..requested.size)
        val granted = List(permissions.length()) { permissions.get(it) as String }.toSet()
        require(granted.size == permissions.length() && when {
            fileOnly -> granted == setOf("files")
            tcpOnly -> granted == setOf("tcp")
            else -> "view" in granted && granted.all { it in requested }
        })
        val androidShare = body.opt("androidScreenShare") == true
        val androidPlayback = body.opt("androidPlaybackAudio") == true
        if (requireAndroidShare && !androidShare) {
            fail("这台设备未发起手机屏幕共享。请在共享手机上选择本机后重试。")
            return
        }
        require(!androidShare || granted == setOf("view"))
        require(!androidPlayback || androidShare && !lowLatency)
        val cursorOverlay = body.opt("cursorOverlay")
        require(cursorOverlay == null || cursorOverlay is Boolean)
        require(cursorOverlay != true || !dataOnly && "view" in granted && !androidShare)
        val maxCustomBitrate = body.opt("maxCustomBitrateKbps")
        val qualityPresets = body.opt("qualityPresets")
        require(qualityPresets == null || qualityPresets is Boolean)
        require(qualityPresets != true || !dataOnly && "view" in granted && !androidShare)
        require(maxCustomBitrate == null || maxCustomBitrate is Int && CustomBitrateScale.validKbps(maxCustomBitrate) &&
            !dataOnly && "view" in granted && !androidShare)
        val binding = AnswerBinding(AnswerBinding.fingerprints(signedSdp), granted, audioSeparated,
            cursorOverlay == true, maxCustomBitrate as? Int, qualityPresets == true)
        if (!restarting && deviceLogin != null) require(binding.fingerprints == deviceLogin.fingerprints &&
            body.opt("remembered") == true && !androidShare)
        val remembered = body.opt("remembered") as? Boolean
        val proof = if (body.has("proof")) body.get("proof") as String else null
        val boot = body.opt("windowsBoot") == true
        if (boot) require(!dataOnly && !androidShare && peerWasPinned && remembered == true && proof == null &&
            recoverFrom == null && granted.all { it == "view" || it == "input" })
        if (fileOnly) require(remembered == true && proof == null && identity.allowsStandaloneFiles(origin, peer))
        if (tcpOnly) require(remembered == true && proof == null && identity.quickPermissions(origin, peer)?.input == true)
        if (viewingConnection) require(remembered == true && proof == null && peerWasPinned)
        if (restarting) {
            require(binding == boundAnswer && proof == null)
        } else {
            val expected = pairingSecret?.let { pairProof(it, peer, identity.id, id) }
            require(validInitialProof(peerWasPinned, expected, proof))
            if (recoveryExpired() || !validRecoveryAnswer(recoverFrom, body.opt("recoverFrom"),
                    remembered, body.opt("sessionReconnect") == true, granted, requested)) {
                fail("原有授权已改变，请从设备列表重新连接")
                return
            }
        }
        processingAnswer = true
        connection.setRemoteDescription(object : SdpCallback() {
            override fun onSetSuccess() = post {
                descriptionApplied = true
                remoteEndOfCandidates = description.lineSequence().any { it.trimEnd() == "a=end-of-candidates" }
                if (!restarting) {
                    boundAnswer = binding
                    relayFallback = allowRelayFallback && !dataOnly && !androidShare && body.opt("relayFallback") == true
                    val startupApplied = body.optJSONObject("initialQualityApplied")
                    val hdrAccepted = offeredStartupHdr != null && startupApplied?.opt("hdr") == true
                    appliedStartupQuality = startupApplied.takeIf {
                        remembered == true && proof == null && !androidShare && "view" in granted &&
                            offeredStartupQuality?.matchesStartupLimits(it, allowHdr = hdrAccepted) == true
                    }
                    if (hdrAccepted && appliedStartupQuality != null) {
                        hdrQuality = offeredStartupQuality
                        hdrRequest = offeredStartupHdr
                        hdrSurface?.waitForFirstFrame()
                        onHdrStatus(null)
                        main.postDelayed(hdrStartupDeadline, 10_000)
                    } else if (appliedStartupQuality != null && hdrSurface != null &&
                        offeredStartupQuality?.let(::directAvcDecoder) != null) {
                        hdrQuality = offeredStartupQuality
                        hdrWaitingForRoute = true
                    }
                    offeredStartupQuality = null
                    offeredStartupHdr = null
                    rememberedGrant = remembered == true
                    windowsBoot = boot
                    supportsSessionReconnect = body.opt("sessionReconnect") == true
                    androidShareHost = androidShare
                    androidPlaybackAudio = androidPlayback
                    repeatDirectRestart = body.opt("repeatDirectRestart") == true
                    val inputFeatures = body.optJSONArray("inputFeatures")
                    val features = (0 until (inputFeatures?.length() ?: 0).coerceAtMost(16))
                        .mapNotNull { inputFeatures?.opt(it) as? String }
                    atomicKeyChords = "input" in granted && "chord" in features
                    preciseTrackpad = "input" in granted && "trackmove" in features
                    motionSupported = "input" in granted && "motion-v1" in features
                    fastTrackpadSupported = motionSupported && preciseTrackpad && "trackpad-v1" in features
                    if (motionSupported) {
                        motionChannel = connection.createDataChannel("motion", DataChannel.Init().apply {
                            ordered = false
                            maxRetransmits = 0
                        })
                    }
                    pairingSecret?.fill(0)
                    main.removeCallbacks(quickAnswerDeadline)
                    if (!dataOnly && !boot) {
                        val advertised = body.optJSONArray("authorizedPermissions")?.let { values ->
                            val count = values.length()
                            if (count > 4) emptyList() else List(count) { values.opt(it) }
                        }
                        val authorized = if (remembered == true) verifiedAuthorizedPermissions(granted, advertised) else null
                        identity.trust(origin, peer, remembered, SessionPermissions.fromScopes(granted),
                            authorizedPermissions = authorized, preserveQuickPermissions = viewingConnection)
                    }
                    onPaired()
                }
                permittedInput = "input" in granted
                permittedClipboard = "clipboard" in granted
                permittedFiles = "files" in granted
                lastAnswerAt = receivedAt
                answered = true
                if (!restarting && deviceLogin != null && connection.connectionState() == PeerConnection.PeerConnectionState.CONNECTED) {
                    currentlyConnected = true
                    main.removeCallbacks(stats)
                    main.post(stats)
                }
                onViewModeChanged()
                processingAnswer = false
                offerInFlight = false
                if (separateAudio) onSeparateAudio(audioSeparated)
                files?.allow(permittedFiles && routeAllowed() && !windowsLocked)
                if (currentlyConnected && routeAllowed()) finishRecovery()
                signalSessionReady()
                pendingCandidates.forEach(::addRemoteCandidate)
                pendingCandidates.clear()
                if (networkHandoff != null) {
                    networkHandoff?.answered(SystemClock.elapsedRealtime())
                    if (currentlyConnected) updateStats()
                    return@post
                }
                if (!restarting) {
                    main.removeCallbacks(deadline)
                    if (!quickConnect && !dataOnly) main.postDelayed(directDeadline, directTimeoutMillis)
                }
                if (!routeAllowed()) status(if (usingRelay) "正在验证服务器中继" else "正在验证 UDP 直连")
                if (currentlyConnected) updateStats()
            }
        }, SessionDescription(SessionDescription.Type.ANSWER, description))
    }

    private fun verifyMediaSections(sdp: String) {
        if (dataOnly) require(AnswerBinding.hasFileOnlyMedia(sdp))
        if (lowLatency) require(sdp.lineSequence().none { it.trimStart().startsWith("m=audio ", ignoreCase = true) })
    }

    private fun acceptCandidate(body: JSONObject) {
        val item = body.getJSONObject("candidate")
        val line = item.getString("candidate")
        require(line.startsWith("candidate:") && line.length <= 4_096)
        if (!validRouteCandidate(line)) return
        val index = item.getInt("sdpMLineIndex")
        require(index in 0..32)
        val mid = item.optString("sdpMid").takeIf { it.isNotBlank() } ?: index.toString()
        require(mid.length <= 64)
        val candidate = IceCandidate(mid, index, line)
        remoteUdpObserved = true
        rememberPublicIpv6(line, remotePublicIpv6)
        if (answered && !offerInFlight) {
            addRemoteCandidate(candidate)
        } else if (pendingCandidates.size < 128) {
            pendingCandidates.add(candidate)
        }
    }

    private fun addRemoteCandidate(candidate: IceCandidate) {
        val generation = restartCount
        connection.addIceCandidate(candidate, object : AddIceObserver {
            override fun onAddSuccess() = post {
                if (restartCount == generation) remoteAdded++
            }

            override fun onAddFailure(error: String) = post {
                if (restartCount == generation) remoteRejected++
            }
        })
    }

    private fun validRouteCandidate(line: String): Boolean =
        if (usingRelay) isRelayUdpCandidate(line) else isDirectUdpCandidate(line) && !isUnusableIceCandidate(line)

    private fun onPathTimeout() {
        if (closed || directPathVerified) return
        if (!relayFallback || !answered || offerInFlight || relayAttempted || !signaling.ready) {
            fail(if (usingRelay) "服务器中继连接超时。" else directPathFailed)
            return
        }
        relayAttempted = true
        waitingForRelay = true
        main.removeCallbacks(fallback)
        main.removeCallbacks(deadline)
        status("UDP 直连失败，正在尝试服务器中继")
        main.postDelayed(relayCredentialDeadline, 5_000)
        if (!signaling.send(JSONObject().put("type", "turn").put("peer", peer).put("session", id))) receiveTurnIce(null)
    }

    fun receiveTurnIce(servers: JSONArray?) {
        if (closed || !waitingForRelay) return
        waitingForRelay = false
        main.removeCallbacks(relayCredentialDeadline)
        if (directPathVerified) return
        val server = readTurnIceServer(servers)
        if (server == null) {
            fail("信令服务器未提供可用的 TURN 中继。")
            return
        }
        relayIceServer = server
        recovering = true
        main.postDelayed(directDeadline, directTimeoutMillis)
        restart()
    }

    private fun scheduleFallback(delay: Long = 5_000) {
        main.removeCallbacks(fallback)
        if (repeatDirectRestart || restartCount < 3) main.postDelayed(fallback, delay)
    }

    private fun recoverConnection() {
        if (closed || currentlyConnected || !answered || offerInFlight || waitingForRelay || networkHandoff != null ||
            !wasConnected || directRestartTried || (!repeatDirectRestart && restartCount >= 3)) return
        val delay = restartDelayMillis()
        if (delay > 0L) {
            scheduleFallback(delay)
            return
        }
        cancelPendingNetworkHandoff()
        directRestartTried = true
        restart()
    }

    fun onDefaultNetworkChanged(handle: Long) {
        cancelPendingNetworkHandoff()
        if (closed || !sessionEstablished || files?.hasPendingTransfer() == true ||
            networkHandoff?.networkHandle == handle) return
        pendingNetworkHandoff = handle
        startPendingNetworkHandoff()
        if (!repeatDirectRestart) cancelPendingNetworkHandoff()
    }

    fun cancelPendingNetworkHandoff() {
        pendingNetworkHandoff = null
        main.removeCallbacks(pendingNetworkHandoffTimer)
    }

    private fun startPendingNetworkHandoff() {
        val handle = pendingNetworkHandoff ?: return
        val previousPair = selectedIcePairId ?: return
        if (closed || files?.hasPendingTransfer() == true) {
            cancelPendingNetworkHandoff()
            return
        }
        if (!signaling.ready || !currentlyConnected || !answered || offerInFlight || recovering ||
            (!repeatDirectRestart && restartCount >= 2)) return
        val delay = restartDelayMillis()
        if (delay > 0L) {
            main.removeCallbacks(pendingNetworkHandoffTimer)
            main.postDelayed(pendingNetworkHandoffTimer, delay)
            return
        }
        cancelPendingNetworkHandoff()
        invalidateViewingInk()
        if (channelReady() && permittedInput) sendInputPacket(JSONObject().put("type", "release"))
        discardMove()
        resetHover()
        pointerButtons = 0
        networkHandoff = NetworkIceHandoff(previousPair, handle)
        recovering = true
        publishCursorPosition()
        directRestartTried = true
        signalSessionReady()
        main.removeCallbacks(fallback)
        main.removeCallbacks(deadline)
        main.postDelayed(networkHandoffDeadline, directTimeoutMillis)
        onNetworkHandoffStarted(handle)
        restart()
    }

    private fun restartDelayMillis(): Long =
        if (repeatDirectRestart) restartBudget.delayMillis(SystemClock.elapsedRealtime()) else 0L

    private fun restart() {
        invalidateViewingInk()
        resetRemoteApps()
        resetScreenModeRoute()
        if (repeatDirectRestart) restartBudget.started(SystemClock.elapsedRealtime())
        restartCount++
        directPathRevision++
        lastDirectProbe = null
        descriptionApplied = false
        localUdpObserved = false
        localGatheringComplete = false
        remoteUdpObserved = false
        remoteEndOfCandidates = false
        remoteAdded = 0
        remoteRejected = 0
        previousRestartPairId = lastSelectedPairId
        iceStageTransport = IceStageTransport()
        val config = directPeerConfiguration(origin, relayIceServer).apply { iceCandidatePoolSize = candidatePoolSize }
        if (!connection.setConfiguration(config)) {
            fail(if (usingRelay) "无法配置服务器中继。" else directPathFailed)
            return
        }
        pendingCandidates.clear()
        outgoingCandidates.clear()
        localPublicIpv6.clear()
        remotePublicIpv6.clear()
        status(when {
            usingRelay -> "正在连接服务器中继"
            networkHandoff != null -> "检测到网络切换，正在恢复 UDP 直连"
            else -> "正在恢复点对点直连"
        })
        makeOffer(restart = true)
    }

    private fun finishRecovery() {
        if (networkHandoff != null) return
        main.removeCallbacks(fallback)
        main.removeCallbacks(deadline)
        main.removeCallbacks(directDeadline)
        directRestartTried = false
        if (!recovering) return
        recovering = false
        resetHover()
        pointerButtons = 0
        if (canInput()) sendInputPacket(JSONObject().put("type", "release"))
        if (pendingNetworkHandoff != null) {
            main.removeCallbacks(pendingNetworkHandoffTimer)
            main.post(pendingNetworkHandoffTimer)
        }
    }

    private fun clearPendingVerifiedFrame() {
        main.removeCallbacks(releasePendingFrame)
        val stale = synchronized(pendingFrameLock) {
            val existing = pendingVerifiedFrame
            pendingVerifiedFrame = null
            existing
        }
        stale?.release()
    }

    private fun setDirectPathVerified(verified: Boolean) {
        if (directPathVerified == verified) return
        val cachedFrame = synchronized(pendingFrameLock) {
            directPathVerified = verified
            val existing = pendingVerifiedFrame
            pendingVerifiedFrame = null
            existing
        }
        main.removeCallbacks(releasePendingFrame)
        audio?.setEnabled(verified && !audioMuted)
        refreshAndroidShareAudio()
        if (verified) {
            if (cachedFrame != null) {
                try {
                    renderer.onFrame(cachedFrame)
                } finally {
                    cachedFrame.release()
                }
            }
            sendTimingPing()
        } else {
            cachedFrame?.release()
        }
        files?.allow(permittedFiles && verified && !windowsLocked)
        tcpMapping?.refresh()
        if (!verified) {
            closeHdrViewer(notify = false)
            publishCursorPosition()
            releaseGamepad()
            clearHostOutputMuteState()
            invalidateViewingInk()
            refreshRemoteAppAccess()
            refreshScreenModeAccess()
            physicalKeyboard.clear()
            clipboardImages?.refresh()
            discardMove()
        } else {
            scheduleHdrViewer()
        }
    }

    private fun rejectDirectPath() {
        setDirectPathVerified(false)
        fail(if (usingRelay) "服务器中继路径校验失败。" else directPathRejected)
    }

    private fun refreshAndroidShareAudio() {
        androidAudioReceiver?.setPlayback(!closed && androidPlaybackAudio && routeAllowed() && !lowLatency && !audioMuted)
    }

    private fun onAndroidShareAudio(channel: DataChannel) {
        if (closed || !androidShareHost || !androidPlaybackAudio || lowLatency || androidAudioChannel != null ||
            channel.label() != androidShareAudioLabel) {
            channel.close()
            channel.dispose()
            return
        }
        androidAudioChannel = channel
        val receiver = AndroidShareAudioReceiver()
        androidAudioReceiver = receiver
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() {
                post {
                    if (androidAudioChannel === channel && channel.state() == DataChannel.State.CLOSED) receiver.close()
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) { receiver.receive(buffer) }
        })
        refreshAndroidShareAudio()
    }

    private fun checkDirectPath(values: Map<String, RTCStats>): Boolean {
        // A nominated pair from a previous-generation stats report is insufficient.
        val selected = values.values.filter { it.type == "transport" }.map {
            val pair = values[it.members["selectedCandidatePairId"] as? String]
                ?.takeIf { it.type == "candidate-pair" && it.members["state"] == "succeeded" }
            candidateRoute(values[pair?.members?.get("localCandidateId") as? String]) to
                candidateRoute(values[pair?.members?.get("remoteCandidateId") as? String])
        }
        if (!answered || offerInFlight) return false
        when (verifyDirectPath(selected, usingRelay)) {
            DirectPathVerification.REJECTED -> {
                rejectDirectPath()
                return false
            }
            DirectPathVerification.PENDING -> return false
            DirectPathVerification.VERIFIED -> Unit
        }
        if (!directPathVerified) {
            setDirectPathVerified(true)
            if (!dataOnly && !sessionEstablished && !channelReady()) {
                main.removeCallbacks(desktopChannelDeadline)
                main.postDelayed(desktopChannelDeadline, 10_000)
            }
            lastDirectProbe = null
            wasConnected = true
            finishRecovery()
            signalSessionReady()
        }
        return !closed
    }

    private fun updateStats() {
        val revision = directPathRevision
        connection.getStats { report -> post {
            if (!currentlyConnected || revision != directPathRevision) return@post
            val values = report.statsMap
            captureIceStage(values)
            if (!checkDirectPath(values)) return@post
            val transport = values.values.firstOrNull { it.type == "transport" && it.members["selectedCandidatePairId"] != null }
            val selectedPair = values[transport?.members?.get("selectedCandidatePairId") as? String]
                ?.takeIf { it.type == "candidate-pair" && it.members["state"] == "succeeded" }
            selectedIcePairId = selectedPair?.id
            if (selectedPair != null) lastSelectedPairId = selectedPair.id
            val handoff = networkHandoff
            if (handoff != null) {
                lastDirectProbe = summarizeDirectProbe(values)
                val idleFileSession = fileOnly && files?.hasPendingTransfer() == false
                if (offerInFlight || selectedPair == null || !handoff.ready(
                        pair = selectedPair.id,
                        bytesReceived = (selectedPair.members["bytesReceived"] as? Number)?.toLong(),
                        now = SystemClock.elapsedRealtime(),
                        idleFileResponses = if (idleFileSession) (selectedPair.members["responsesReceived"] as? Number)?.toLong() else null,
                        idleFileChannelOpen = idleFileSession && files?.available() == true,
                    )) return@post
                networkHandoff = null
                previousRestartPairId = null
                captureIceStage(values)
                lastDirectProbe = null
                main.removeCallbacks(networkHandoffDeadline)
                finishRecovery()
                signalSessionReady()
            }
            if (previousRestartPairId != null && selectedPair != null && !recovering) {
                previousRestartPairId = null
                captureIceStage(values)
            }
            val pair = selectedPair
            val local = candidateRoute(values[pair?.members?.get("localCandidateId") as? String])
            val remote = candidateRoute(values[pair?.members?.get("remoteCandidateId") as? String])
            val diagnosticNow = SystemClock.elapsedRealtime()
            onIceDiagnostics(listOfNotNull(describeIceStage(), iceDiagnostics(values, pair),
                iceProbeTiming(pair, diagnosticNow)).joinToString("\n\n"))
            hostPair = local?.type == "host" && remote?.type == "host"
            val route = describeRoute(local, remote)
            val rttMs = pair?.seconds("currentRoundTripTime")?.let { (it * 1000).roundToInt() }
            val rtt = rttMs?.let { "链路 RTT $it ms" }
            val mode = when {
                fileOnly -> if (canTransfer()) "仅文件传输" else "正在连接文件通道"
                tcpOnly -> if (tcpMapping?.isAvailable() == true) "独立端口映射" else "正在连接端口映射通道"
                !permittedInput -> "仅观看"
                pictureInPicture -> "小窗观看 · 操控暂停"
                viewOnlyOverride -> "仅观看(已暂停)"
                pendingDisplaySwitch != null -> "切屏待确认 · 操控暂停"
                screenModes.blocksInput -> "分辨率待确认 · 操控暂停"
                else -> "可操控"
            }
            if (!dataOnly) onQuickLatency(rttMs?.let { "${it}ms" } ?: "连")
            val controlRtt = inputRtt?.takeIf { diagnosticNow - inputRttAt < 4_500 }?.let { "通道 RTT $it ms" }
            status(listOfNotNull(route, rtt, controlRtt, mode).joinToString(" · "))
            if (dataOnly) return@post
            val incomingVideo = values.values.filter {
                it.type == "inbound-rtp" && it.members["kind"] == "video" &&
                    (it.members["framesDecoded"] as? Number)?.toLong()?.let { count -> count > 0 } == true
            }.maxByOrNull { (it.members["framesDecoded"] as Number).toLong() }
            if (incomingVideo == null) onVideoDelivery(null)
            onDecodedQuality(decodedQuality(incomingVideo, values))
        } }
    }

    private fun iceProbeTiming(pair: RTCStats?, now: Long): String? {
        if (iceProbeSample?.pair != pair?.id) iceProbeMeasured = null
        val sample = pair?.let {
            IceProbeSample(it.id, (it.members["responsesReceived"] as? Number)?.toLong(), it.seconds("totalRoundTripTime"))
        }
        if (sample != null) iceProbeWindow(iceProbeSample, sample)?.let { iceProbeMeasured = now to it }
        iceProbeSample = sample
        val (at, measurement) = iceProbeMeasured ?: return null
        val age = now - at
        if (age !in 0..10_000) return null
        return "链路探测均值 ${measurement.averageMillis} ms · 最近一组 ${measurement.responses} 次应答 · ${(age / 1000.0).roundToInt()} 秒前"
    }

    private fun candidateRoute(stats: RTCStats?): CandidateRoute? = stats?.let {
        val members = it.members
        CandidateRoute(members["candidateType"] as? String, members["protocol"] as? String,
            members["relayProtocol"] as? String, classifyCandidateAddress(it.candidateAddress()))
    }

    private fun RTCStats.candidateAddress(): String? =
        (members["address"] as? String)?.takeUnless(String::isBlank) ?: members["ip"] as? String

    private fun requiredChannelState(): DataChannel.State? = when {
        fileOnly -> files?.channelState()
        tcpOnly -> tcpMapping?.channelState()
        else -> inputChannel?.state()
    }

    private fun captureIceStage(values: Map<String, RTCStats>) {
        if (!descriptionApplied) return
        iceStageTransport = iceStageTransport(values, previousRestartPairId)
        // During a restart libwebrtc can continue reporting the previous round's candidates.
        if (previousRestartPairId == null) {
            for (candidate in values.values.filter(::hasDirectUdpCandidateStats)) {
                if (candidate.type == "local-candidate") localUdpObserved = true
                if (candidate.type == "remote-candidate") remoteUdpObserved = true
            }
        }
    }

    private fun describeIceStage(): String {
        val local = true.takeIf { localUdpObserved }
            ?: false.takeIf { descriptionApplied && localGatheringComplete }
        val remote = true.takeIf { remoteUdpObserved } ?: false.takeIf { remoteEndOfCandidates }
        val ice = connection.iceConnectionState()
        val selectedUdp = iceStageTransport.selectedUdp ?: false.takeIf {
            descriptionApplied && (ice == PeerConnection.IceConnectionState.CHECKING || ice == PeerConnection.IceConnectionState.FAILED)
        }
        return IceStage(descriptionApplied, local, remote, selectedUdp, iceStageTransport.dtls,
            requiredChannelState()?.name?.lowercase(), fileOnly, remoteAdded, remoteRejected).describe()
    }

    private fun summarizeDirectProbe(values: Map<String, RTCStats>): String {
        data class Endpoint(val family: IceAddressFamily, val scope: CandidateAddress)
        val endpoints = values.filterValues(::hasDirectUdpCandidateStats).mapValues { (_, candidate) ->
            Endpoint(iceAddressFamily(candidate.candidateAddress()), classifyCandidateAddress(candidate.candidateAddress()))
        }
        fun counts(type: String, label: String): String {
            val items = endpoints.filterKeys { values[it]?.type == type }.values
            val v4 = items.count { it.family == IceAddressFamily.IPV4 }
            val v6 = items.count { it.family == IceAddressFamily.IPV6 }
            val publicV6 = maxOf(items.count { it.family == IceAddressFamily.IPV6 && it.scope == CandidateAddress.PUBLIC },
                if (type == "local-candidate") localPublicIpv6.size else remotePublicIpv6.size)
            return "$label UDP 候选 · IPv4 $v4 · IPv6 $v6 · 公网 IPv6 $publicV6 · 地址族未知 ${items.size - v4 - v6}"
        }
        val allPairs = values.values.filter { it.type == "candidate-pair" }
        val classified = allPairs.mapNotNull { pair ->
            val local = endpoints[pair.members["localCandidateId"] as? String] ?: return@mapNotNull null
            val remote = endpoints[pair.members["remoteCandidateId"] as? String] ?: return@mapNotNull null
            val label = when {
                local.family == IceAddressFamily.IPV4 && remote.family == IceAddressFamily.IPV4 ->
                    if (local.scope == CandidateAddress.PUBLIC && remote.scope == CandidateAddress.PUBLIC) "公网 IPv4" else "其他 IPv4"
                local.family == IceAddressFamily.IPV6 && remote.family == IceAddressFamily.IPV6 ->
                    if (local.scope == CandidateAddress.PUBLIC && remote.scope == CandidateAddress.PUBLIC) "公网 IPv6" else "其他 IPv6"
                else -> "地址族未知"
            }
            label to pair
        }.groupBy({ it.first }, { it.second })
        return buildList {
            add(counts("local-candidate", "本机"))
            add(counts("remote-candidate", "对端"))
            if (allPairs.isEmpty()) add("ICE 样本中没有候选对")
            for (label in listOf("公网 IPv4", "其他 IPv4", "公网 IPv6", "其他 IPv6", "地址族未知")) {
                val pairs = classified[label] ?: continue
                add("$label UDP 候选对 ${pairs.size} · " + iceCheckSummary(label, pairs.map { it.members }))
            }
            val unclassified = allPairs.size - classified.values.sumOf { it.size }
            if (unclassified > 0) add("候选对信息不完整 · $unclassified 对")
        }.joinToString("\n")
    }

    private fun iceDiagnostics(values: Map<String, RTCStats>, selected: RTCStats?): String? {
        val family = selected?.let { pairs ->
            listOf("localCandidateId", "remoteCandidateId").map { key ->
                val candidate = values[pairs.members[key] as? String]
                when (iceAddressFamily(candidate?.candidateAddress())) {
                    IceAddressFamily.IPV4 -> "IPv4"
                    IceAddressFamily.IPV6 -> "IPv6"
                    IceAddressFamily.UNKNOWN -> "未知"
                }
            }.joinToString(" / ")
        }
        fun publicIpv6(candidate: RTCStats?): Boolean {
            val address = candidate?.candidateAddress()
            return iceAddressFamily(address) == IceAddressFamily.IPV6 &&
                classifyCandidateAddress(address) == CandidateAddress.PUBLIC &&
                candidate?.members?.get("protocol") == "udp" && candidate.members["candidateType"] != "relay"
        }
        val local = maxOf(localPublicIpv6.size, values.values.count { it.type == "local-candidate" && publicIpv6(it) })
        val remote = maxOf(remotePublicIpv6.size, values.values.count { it.type == "remote-candidate" && publicIpv6(it) })
        val pairs = values.values.filter {
            it.type == "candidate-pair" && publicIpv6(values[it.members["localCandidateId"] as? String]) &&
                publicIpv6(values[it.members["remoteCandidateId"] as? String])
        }
        if (family == null && local == 0 && remote == 0) return null
        return listOfNotNull(family?.let { "当前 $it" }, "公网 IPv6 UDP 候选 $local / $remote",
            publicIpv6CheckSummary(pairs.map { it.members })).joinToString(" · ")
    }

    private fun rememberPublicIpv6(line: String, observed: MutableSet<String>) {
        if (observed.size >= 32) return
        val fields = line.trim().split(iceCandidateFields, limit = 9)
        if (fields.size < 8 || !fields[2].equals("udp", ignoreCase = true) || fields[6] != "typ" || fields[7] == "relay") return
        val address = fields[4]
        if (iceAddressFamily(address) == IceAddressFamily.IPV6 && classifyCandidateAddress(address) == CandidateAddress.PUBLIC) {
            observed.add(address.lowercase() + "|" + fields[5])
        }
    }

    private fun RTCStats.seconds(key: String): Double? =
        (members[key] as? Number)?.toDouble()?.takeIf { it.isFinite() && it in 0.0..86400.0 }

    private fun decodedQuality(video: RTCStats?, stats: Map<String, RTCStats>): String? {
        val width = (video?.members?.get("frameWidth") as? Number)?.toInt() ?: return null
        val height = (video.members["frameHeight"] as? Number)?.toInt() ?: return null
        if (height <= 0 || width <= 0) return null
        val codec = (video.members["codecId"] as? String)?.let(stats::get)
        val timings = VideoTimings(
            framesDecoded = (video.members["framesDecoded"] as Number).toLong(),
            totalDecodeSeconds = video.cumulativeSeconds("totalDecodeTime"),
            framesDropped = (video.members["framesDropped"] as? Number)?.toLong(),
            jitterBufferSeconds = video.cumulativeSeconds("jitterBufferDelay"),
            jitterBufferEmitted = (video.members["jitterBufferEmittedCount"] as? Number)?.toLong(),
            jitterBufferTargetSeconds = video.cumulativeSeconds("jitterBufferTargetDelay"),
            jitterBufferMinimumSeconds = video.cumulativeSeconds("jitterBufferMinimumDelay"),
            timestampUs = video.timestampUs,
            framesReceived = (video.members["framesReceived"] as? Number)?.toLong(),
            packetsLost = (video.members["packetsLost"] as? Number)?.toLong(),
            freezeCount = (video.members["freezeCount"] as? Number)?.toLong(),
            retransmittedPackets = (video.members["retransmittedPacketsReceived"] as? Number)?.toLong(),
            assemblySeconds = video.cumulativeSeconds("totalAssemblyTime"),
            framesAssembledFromMultiplePackets = (video.members["framesAssembledFromMultiplePackets"] as? Number)?.toLong(),
        )
        val previous = lastVideoStats?.takeIf { it.first == video.id }?.second
        lastVideoStats = video.id to timings
        val fps = windowFrameRate(previous?.framesDecoded, timings.framesDecoded, previous?.timestampUs, timings.timestampUs)
            ?: (video.members["framesPerSecond"] as? Number)?.toDouble()?.takeIf { it in 0.0..240.0 }?.roundToInt()
        onVideoDelivery(videoDeliverySummary(previous, timings))
        return listOfNotNull(
            "${width}×${height}", fps?.let { "解码 $it fps" },
            videoCodecName(codec?.members?.get("mimeType") as? String),
            video.seconds("jitter")?.let { "RTP 抖动 ${(it * 1000).roundToInt()} ms" },
            recentBufferMillis(previous, timings)?.let { "缓冲 ${it.roundToInt()} ms" },
            recentDecodeMillis(previous, timings)?.let { "解码 ${it.roundToInt()} ms" },
            recentDroppedFrames(previous, timings)?.let { "丢帧 $it" },
            recentTargetBufferMillis(previous, timings)?.let { "目标缓冲 ${it.roundToInt()} ms" },
            recentMinimumBufferMillis(previous, timings)?.let { "最小缓冲 ${it.roundToInt()} ms" },
            videoDecoderSummary(video.members["decoderImplementation"] as? String,
                video.members["powerEfficientDecoder"] as? Boolean),
        ).joinToString(" · ")
    }

    private fun RTCStats.cumulativeSeconds(key: String): Double? =
        (members[key] as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0 }

    private fun post(action: () -> Unit) {
        main.post {
            if (closed) return@post
            try {
                action()
            } catch (_: Exception) {
                fail("无法完成 WebRTC 会话")
            }
        }
    }

    private open inner class SdpCallback : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(error: String) = post { fail("无法创建会话协商信息") }
        override fun onSetFailure(error: String) = post { fail("无法应用会话协商信息") }
    }

    private inner class ConnectionObserver : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = post {
            localGatheringComplete = state == PeerConnection.IceGatheringState.COMPLETE
        }
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onDataChannel(channel: DataChannel) {
            main.post {
                if (channel.label() == "cursor-v1") onCursorChannel(channel) else onAndroidShareAudio(channel)
            }
        }
        override fun onRenegotiationNeeded() = Unit
        override fun onAddTrack(receiver: RtpReceiver, mediaStreams: Array<out MediaStream>) = render(receiver)
        override fun onTrack(transceiver: RtpTransceiver) = render(transceiver.receiver)

        private fun render(receiver: RtpReceiver) {
            if (dataOnly) return
            val mediaTrack = receiver.track()
            if (mediaTrack is AudioTrack) {
                post {
                    if (!lowLatency) audio = mediaTrack
                    mediaTrack.setEnabled(!lowLatency && !audioMuted && routeAllowed())
                }
                return
            }
            val track = mediaTrack as? VideoTrack ?: return
            post {
                if (video != track) {
                    clearPendingVerifiedFrame()
                    video?.removeSink(guardedRenderer)
                    video = track
                    track.addSink(guardedRenderer)
                }
            }
        }

        override fun onIceCandidate(candidate: IceCandidate) {
            val body = JSONObject().put("candidate", JSONObject()
                .put("candidate", candidate.sdp).put("sdpMid", candidate.sdpMid)
                .put("sdpMLineIndex", candidate.sdpMLineIndex))
            post {
                if (!validRouteCandidate(candidate.sdp)) return@post
                localUdpObserved = true
                rememberPublicIpv6(candidate.sdp, localPublicIpv6)
                if (offerSent) {
                    signaling.relay(peer, "candidate", id, body)
                } else if (outgoingCandidates.size < 128) {
                    outgoingCandidates.add(body)
                }
            }
        }

        override fun onSelectedCandidatePairChanged(event: CandidatePairChangeEvent) = post {
            if (!offerInFlight && (!validRouteCandidate(event.local.sdp) || !validRouteCandidate(event.remote.sdp))) {
                rejectDirectPath()
                return@post
            }
            directPathRevision++
            if (currentlyConnected) updateStats()
        }

        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = post {
            when (state) {
                PeerConnection.IceConnectionState.CONNECTED, PeerConnection.IceConnectionState.COMPLETED -> {
                    currentlyConnected = true
                    main.removeCallbacks(stats)
                    main.post(stats)
                }
                PeerConnection.IceConnectionState.FAILED, PeerConnection.IceConnectionState.DISCONNECTED -> {
                    if (androidShareHost && sessionEstablished) {
                        close(reason = "屏幕共享连接中断，请重新申请观看")
                        return@post
                    }
                    val lostConnection = currentlyConnected
                    currentlyConnected = false
                    selectedIcePairId = null
                    directPathRevision++
                    setDirectPathVerified(false)
                    iceStageTransport = IceStageTransport()
                    main.removeCallbacks(desktopChannelDeadline)
                    main.removeCallbacks(directProbe)
                    main.post(directProbe)
                    discardMove()
                    resetHover()
                    pointerButtons = 0
                    inputRtt = null
                    iceProbeSample = null
                    iceProbeMeasured = null
                    pingSentAt = 0
                    lastVideoStats = null
                    clearHostVideo()
                    onVideoDelivery(null)
                    onIceDiagnostics(null)
                    main.removeCallbacks(stats)
                    if (lostConnection && wasConnected) {
                        val canAttemptRestart = answered && !offerInFlight && !directRestartTried
                        val cooldown = if (canAttemptRestart) restartDelayMillis() else 0L
                        if (canAttemptRestart) scheduleFallback(maxOf(850L, cooldown))
                        if (!recovering) {
                            recovering = true
                            main.removeCallbacks(deadline)
                            main.removeCallbacks(directDeadline)
                            val pacingDelay = if (repeatDirectRestart && canAttemptRestart) maxOf(850L, cooldown) else 0L
                            main.postDelayed(directDeadline, directTimeoutMillis + pacingDelay)
                        }
                    }
                    if (dataOnly) signalSessionReady()
                    status("连接中断，正在重试")
                }
                else -> Unit
            }
        }
    }

    companion object {
        private val iceCandidateFields = Regex("\\s+")

        private const val directTimeoutMillis = 12_000L
        private const val directHostNoAnswer = "电脑未确认仅 P2P 直连，请检查电脑在线状态和客户端版本。"
        private const val directPathFailed = "未能建立 UDP 直连，请检查两端网络后重试。"
        private const val directPathRejected = "连接未使用 UDP 直连，已断开。"
        private const val maxClipboardMessage = 200_000
        private const val maxClipboardText = 32_768
        private const val maxMoveBuffer = 2_048L
        // Keep headroom within the Windows input limit even with high-rate touch sampling.
        private const val touchPointerIntervalMillis = 8L
        private const val maxInputBuffer = 131_072L
        private const val motionFenceTimeoutMillis = 500L
        private const val trackpadIdleMillis = 100L
        private val relativePointerActions = setOf("relmove", "trackmove", "relbutton", "wheel")
        private val keyboardInputTypes = setOf("key", "chord", "text")
    }
}
