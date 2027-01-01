package app.ownremote.client

import android.animation.ValueAnimator
import android.app.Activity
import android.media.AudioAttributes
import android.media.AudioManager
import android.app.AlertDialog
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Point
import android.graphics.RectF
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.Icon
import android.graphics.Rect
import android.hardware.input.InputManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.util.Rational
import android.text.InputType
import android.text.InputFilter
import android.text.TextUtils
import android.view.Gravity
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.Surface
import android.view.SurfaceHolder
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsAnimation
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.InputMethodManager
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Spinner
import android.widget.TextView
import okhttp3.Call
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.EglBase
import org.webrtc.PeerConnectionFactory
import org.webrtc.RendererCommon
import org.webrtc.RemoteVideoDecoderFactory
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.hypot
import kotlin.math.roundToInt

internal enum class AudioMode(val label: String) {
    SYNCHRONIZED("声音与画面同步（默认）"),
    SEPARATE("低延迟（保留声音）"),
    SILENT("低延迟（不传声音）");

    companion object {
        fun fromFlags(lowLatency: Boolean, separateAudio: Boolean): AudioMode = when {
            lowLatency -> SILENT
            separateAudio -> SEPARATE
            else -> SYNCHRONIZED
        }
    }
}

open class MainActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())
    private val background = Executors.newSingleThreadExecutor()
    private val signalStartup = Executors.newSingleThreadExecutor()
    private val updateExecutor = Executors.newSingleThreadExecutor()
    private val appUpdate by lazy { AndroidAppUpdate() }
    private var updateBusy = false
    private var verifiedUpdate: File? = null
    private val preferences by lazy { getSharedPreferences("connections", Context.MODE_PRIVATE) }
    private lateinit var identity: DeviceIdentity
    private lateinit var signaling: Signaling
    private lateinit var egl: EglBase
    private lateinit var factory: PeerConnectionFactory
    private var decoderFactory: RemoteVideoDecoderFactory? = null
    private val releasePreparedCodec = Runnable { decoderFactory?.discardPrepared() }
    private lateinit var rootContainer: FrameLayout
    private var lobbyDrawStarted = false
    private var deferredMedia: Result<StartupMedia>? = null
    private lateinit var lobbyView: LinearLayout
    private lateinit var serverSetupCard: LinearLayout
    private lateinit var serverSetupToggleButton: Button
    private var serverSetupExpanded = false
    private lateinit var fileWorkspace: ScrollView
    private lateinit var filePeerView: TextView
    private lateinit var fileConnectionView: TextView
    private lateinit var fileReadyView: TextView
    private lateinit var fileProgressView: TextView
    private lateinit var fileSendButton: Button
    private lateinit var folderSendButton: Button
    private lateinit var folderCancelButton: Button
    private lateinit var browseFilesButton: Button
    private var sessionBackCallback: OnBackInvokedCallback? = null
    private lateinit var viewer: FrameLayout
    private lateinit var renderer: SurfaceViewRenderer
    private var hdrViewerSurface: HdrViewerSurface? = null
    private var hdrPlaybackStatus: String? = null
    private lateinit var viewerAnnotation: ViewerAnnotationView
    private lateinit var remoteCursor: RemoteCursorView
    private lateinit var virtualTouchpad: VirtualTouchpadView
    private var virtualTouchpadPosition: TouchpadVector? = null
    private lateinit var gameOverlay: GameControlsView
    private lateinit var virtualGamepad: VirtualGamepadView
    private lateinit var fullKeyboard: FullKeyboardView
    private lateinit var floatingBall: TextView
    private lateinit var miniHud: TextView
    private lateinit var toolbarPanel: LinearLayout
    private enum class DrawerPage { MAIN, DISPLAY, SECURITY, PERIPHERALS }
    private var activeDrawerPage = DrawerPage.MAIN
    private lateinit var drawerPages: Map<DrawerPage, View>
    private lateinit var drawerScroll: ScrollView
    private lateinit var drawerControlSection: LinearLayout
    private lateinit var drawerAnnotationRow: LinearLayout
    private lateinit var drawerSecurityNavRow: View
    private lateinit var drawerPeripheralsNavRow: View
    private lateinit var drawerQuickActionsCard: View
    private lateinit var drawerDisplaySubtitle: TextView
    private lateinit var drawerDisplayQualityRow: LinearLayout
    private lateinit var drawerDisplayMonitorList: LinearLayout
    private lateinit var drawerDisplayCursorValue: TextView
    private lateinit var drawerDisplayScreenModeRow: View
    private lateinit var drawerDisplayVirtualRow: View
    private lateinit var drawerQuickDockMainBtn: Button
    private lateinit var touchDirectButton: Button
    private lateinit var touchPointerButton: Button
    private lateinit var touchNativeButton: Button
    private lateinit var floatingMouseToggleButton: Button
    private lateinit var floatingMouseBar: LinearLayout
    private var floatingMouseButtonsEnabled = false
    private lateinit var drawerTouchpadToggleBtn: Button
    private lateinit var drawerRightDragToggleBtn: Button
    private lateinit var drawerHostMuteBtn: Button
    private var drawerWindowsSignIn: View? = null
    private lateinit var drawerMouseLockBtn: Button
    private lateinit var quickTypeBar: LinearLayout
    private lateinit var quickTypeInput: EditText
    private enum class KeyboardTab(val label: String) {
        IME("输入法"),
        SHORTCUTS("快捷键"),
        FULL_PC("电脑键盘"),
    }
    private var activeKeyboardTab = KeyboardTab.IME
    private var keyboardTranslucent = false
    private var imeBottomInsetPx = 0
    private var systemBottomInsetPx = 0
    private var lastViewerAnchorNormY: Float? = null
    private val keyboardTabButtons = LinkedHashMap<KeyboardTab, Button>()
    private lateinit var keyboardAlphaButton: Button
    private lateinit var imeQuickStripContainer: View
    private lateinit var shortcutsGridContainer: View
    private lateinit var endpoint: EditText
    private lateinit var name: EditText
    private lateinit var statusView: TextView
    private lateinit var cancelReconnectButton: Button
    private lateinit var directFailureButton: Button
    private lateinit var tcpSessionButton: Button
    private lateinit var sessionStatusView: TextView
    private lateinit var qualityView: TextView
    private lateinit var transferView: TextView
    private lateinit var modeButton: Button
    private lateinit var fitButton: Button
    private lateinit var displayButton: Button
    private lateinit var displaySwitchCover: TextView
    private lateinit var connectingOverlay: TextView
    private lateinit var audioButton: Button
    private lateinit var privacyButton: Button
    private lateinit var fullKeyboardButton: Button
    private lateinit var gameButton: Button
    private lateinit var gamepadButton: Button
    private lateinit var orientButton: Button
    private lateinit var viewOnlyButton: Button
    private lateinit var annotationButton: Button
    private lateinit var clearAnnotationButton: Button
    private lateinit var controlTools: List<View>
    private var annotating = false
    private lateinit var devices: LinearLayout
    private lateinit var touchEngine: TouchInputEngine
    private val mouseButtons = MouseButtons()
    private var mouseLockSession: RemoteSession? = null
    private var mouseLockRequested = false
    private var mouseLockBackCallback: OnBackInvokedCallback? = null
    private var mouseLockEscapeDown = false
    private var capturedRemainderX = 0.0
    private var capturedRemainderY = 0.0
    private val mouseLockTimeout = Runnable {
        if (mouseLockSession != null && !viewer.hasPointerCapture()) {
            clearMouseLock()
            showBanner("Android 未锁定鼠标，请重试")
        }
    }
    private var attempt: RemoteSession? = null
    private var fileAttempt: RemoteSession? = null
    private var preparedDesktopOffer: PreparedDesktopOffer? = null
    private val releaseIdleLogin = Runnable { if (!foreground) discardDesktopOffer() }
    private var failedLoginTarget: DesktopOfferTarget? = null
    private var retryLoginAfter = 0L
    private var suggestedDesktopOffer: DesktopOfferTarget? = null
    private var prepareDesktopOfferTask: Runnable? = null
    private var mediaStartupError: String? = null
    private val mediaReady get() = androidScreenShare != null
    private var androidScreenShare: AndroidScreenShare? = null
    private lateinit var shareScreenButton: Button
    private var physicalKeyboardListenerRegistered = false
    private val physicalKeyboardListener = object : InputManager.InputDeviceListener {
        override fun onInputDeviceAdded(deviceId: Int) = Unit
        override fun onInputDeviceChanged(deviceId: Int) { attempt?.releasePhysicalDevice(deviceId) }
        override fun onInputDeviceRemoved(deviceId: Int) {
            attempt?.releasePhysicalDevice(deviceId)
            if (mouseLockSession != null && (mouseButtons.isHeldBy(deviceId) || !hasPointerLockDevice())) release()
        }
    }
    private var activePeerId: String? = null
    private var enrollCall: Call? = null
    private var activeOrigin = ""
    private var enrollmentComplete = false
    private var remoteClipboard: String? = null
    private var clipboardImageDialog: AlertDialog? = null
    private var remoteAppPicker: AlertDialog? = null
    private var screenModePicker: AlertDialog? = null
    private var moreToolsPicker: AlertDialog? = null
    private var tcpMappingDialog: AlertDialog? = null
    private var remoteFileBrowser: RemoteFileBrowserDialog? = null
    private val miniWindow = MiniWindow()
    private var miniWindowActions: List<PendingIntent> = emptyList()
    private var miniWindowReceiverRegistered = false
    private var miniWindowEntered = false
    private val miniWindowReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val session = attempt ?: return
            if (!miniWindow.accepts(session.id, intent.getStringExtra("token"), isInPictureInPictureMode)) return
            when (intent.getStringExtra("action")) {
                "mute" -> if (!session.lowLatency) {
                    session.audioMuted = !session.audioMuted
                    audioButton.text = if (session.audioMuted) "已静音" else "声音"
                    syncDrawerTileStyles()
                    updateMiniWindowParams()
                }
                "disconnect" -> session.close()
            }
        }
    }
    private var requestedQuality = VideoQuality()
    private var confirmedQuality = VideoQuality()
    private var qualityFeedback: String? = null
    private var nextQualityRequestAt = 0L
    private var qualitySettingsDialog: AlertDialog? = null
    private var updateQualitySettings: (() -> Unit)? = null
    private val refreshQualitySettings = Runnable { updateQualitySettings?.invoke() }
    private var pendingWirelessViewOnly: Boolean? = null
    private var decodedVideo: String? = null
    private var videoDelivery: String? = null
    private var hostVideo: String? = null
    private var iceDiagnostics: String? = null
    private var separateAudioEnabled: Boolean? = null
    private var directFailureReport: String? = null
    private var diagnosticsDialog: AlertDialog? = null
    private var displayedDiagnostics: String? = null
    private val diagnosticsUpdate = Runnable {
        val dialog = diagnosticsDialog ?: return@Runnable
        val text = diagnosticsText()
        if (text != displayedDiagnostics) {
            displayedDiagnostics = text
            dialog.setMessage(text)
        }
    }
    private var sessionAudioDialog: AlertDialog? = null
    private var remoteDisplays: List<RemoteDisplay> = emptyList()
    private var currentDisplayId: String = ""
    private var pendingSavedDisplayId: String? = null
    private var preferredDisplayFallbackTried = false
    private var sessionUsesWirelessDisplay = false
    private var centerCursorAfterDisplaySwitch = false
    private var privacyEnabled = false
    private var privacyPendingMessage: String? = null
    private val privacyTimeout = Runnable {
        clearPrivacyPending()
        if (inSession) showBanner("未收到防窥切换确认")
    }

    private fun clearPrivacyPending() {
        main.removeCallbacks(privacyTimeout)
        val message = privacyPendingMessage ?: return
        privacyPendingMessage = null
        if (::transferView.isInitialized && transferView.text.toString() == message) showTransferStatus("")
    }
    private var gameOverlayVisible = false
    private var virtualGamepadVisible = false
    private var fullKeyboardVisible = false
    private var followLocalAppliedDisplay: String? = null
    private var documentPicker = 0
    private var documentPickerSession: RemoteSession? = null
    private var incomingOffer: FileOffer? = null
    private var incomingFileDialog: AlertDialog? = null
    private var incomingFileDialogSession: RemoteSession? = null
    private var incomingFileDialogOffer: FileOffer? = null
    private var incomingFolderOffer: FolderOffer? = null
    private var incomingFolderDialog: AlertDialog? = null
    private var incomingFolderDialogSession: RemoteSession? = null
    private var sessionLandscape = true
    private var toolbarExpanded = false
    private var miniHudVisible = false
    private var inSession = false
    private var destroying = false
    private var foreground = false
    private val defaultNetworkChange = DefaultNetworkChange()
    private var defaultNetworkCallback: ConnectivityManager.NetworkCallback? = null
    private var pendingNetworkSession: RemoteSession? = null
    private val finishNetworkChange = Runnable {
        val session = pendingNetworkSession
        pendingNetworkSession = null
        val changed = defaultNetworkChange.finish() ?: return@Runnable
        if (foreground && session != null && attempt === session) session.onDefaultNetworkChanged(changed)
        if (canPrepareDesktopOffer()) {
            discardDesktopOffer()
            scheduleDesktopOffer(suggestedDesktopOffer)
        }
    }
    private var reconnectDelayMs = 2_000L
    private var lastDevicesEvent: JSONObject? = null
    private var onlineDeviceIds = emptySet<String>()
    private var groupFilter: String? = null
    private data class ReconnectRequest(
        val origin: String,
        val peer: String,
        val oldSession: String?,
        val permissions: SessionPermissions,
        val viewOnly: Boolean,
        val fileOnly: Boolean,
        val viewingConnection: Boolean,
        val audioMode: AudioMode,
        val expiresAt: Long,
    )
    private var reconnectRequest: ReconnectRequest? = null
    private val reconnectTimeout = Runnable { cancelReconnect("自动重连超时，请从设备列表重新连接") }
    private var shortcutTarget: DeviceShortcutTarget? = null
    private var shortcutPreflightError: String? = null
    private var deviceSettingsDialog: AlertDialog? = null
    private val shortcutTimeout = Runnable { cancelDeviceShortcut("无法取得电脑在线状态，请检查网络后重试") }
    private var gameBackCallback: OnBackInvokedCallback? = null
    private val stickyModifiers = LinkedHashSet<String>()
    private val modifierButtons = LinkedHashMap<String, MutableList<Button>>()
    private val pcModifiers = listOf("Ctrl" to "ControlLeft", "Alt" to "AltLeft", "Shift" to "ShiftLeft", "Win" to "MetaLeft")
    private var frameSize = 0 to 0
    private val stableVideoViewport = StableVideoViewport()
    private var zoomResetAnimator: ValueAnimator? = null
    @Volatile private var viewerGeneration = 0
    private val awaitingFirstSwap = java.util.concurrent.atomic.AtomicInteger(-1)
    private var observesFirstSwap = false
    @Volatile private var displayFrameRevision = 0
    @Volatile private var cursorFrameGate: Any? = null
    private val cursorPredictor = CursorPredictor()
    private enum class TouchpadCenter { LOCAL, SYNC_HOST }
    private var pendingTouchpadCenter: TouchpadCenter? = null
    private val cursorPredictionExpiry = Runnable { refreshCursor() }
    private val cursorGateFallback = Runnable {
        if (cursorFrameGate != null && frameSize.first > 0 && frameSize.second > 0 &&
            displaySwitchCover.visibility != View.VISIBLE) {
            cursorFrameGate = null
            refreshCursor()
        }
    }
    private var decodedFrameCadence: DecodedFrameCadence? = null
    @Volatile private var presentedFrameRate: PresentedFrameRate? = null

    private val longPressCheck = Runnable {
        val active = attempt ?: return@Runnable
        if (!active.canInput()) return@Runnable
        val actions = touchEngine.onLongPress(SystemClock.uptimeMillis())
        dispatchPointerActions(active, actions)
    }
    private var identityUnavailable = false
    private var signalingRetryPending = false
    private val autoReconnect = Runnable { resumeSignaling() }
    private val refresh = object : Runnable {
        override fun run() {
            if (signaling.ready) requestDevicePresence()
            main.postDelayed(this, 5_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_MUSIC
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (Build.VERSION.SDK_INT >= 28) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        @Suppress("DEPRECATION")
        window.statusBarColor = screenBackground
        @Suppress("DEPRECATION")
        window.navigationBarColor = screenBackground
        val touchSlop = ViewConfiguration.get(this).scaledTouchSlop.toFloat()
        touchEngine = TouchInputEngine(
            tapSlopPx = touchSlop.coerceAtLeast(dp(10).toFloat()),
            edgeMarginPx = dp(28).toFloat(),
            pointerTapSlopPx = touchSlop,
            pointerPanMarginPx = dp(8).toFloat(),
            density = resources.displayMetrics.density,
        ).apply {
            touchpadSensitivity = preferences.getFloat("touchpad_sensitivity", 1.0f).coerceIn(0.4f, 2.5f)
            capturedMouseSensitivity = preferences.getFloat("captured_mouse_sensitivity", 1.0f).coerceIn(0.4f, 2.5f)
        }
        try {
            // Start native media setup alongside identity loading, signaling and the device list.
            background.execute {
                val result = runCatching { createStartupMedia() }
                // Activity's handler still delivers this cleanup after session callbacks are removed.
                runOnUiThread {
                    if (destroying || isFinishing || !::rootContainer.isInitialized) {
                        result.getOrNull()?.release()
                    } else if (!lobbyDrawStarted) {
                        deferredMedia = result
                    } else {
                        finishMediaStartup(result)
                    }
                }
            }
            background.execute { RemotePreviewCache.sweepOnce(applicationContext.cacheDir) }
            identity = DeviceIdentity(this)
            background.execute { ClipboardImageProvider.cleanup(applicationContext) }
            signaling = createSignaling(identity, ::onSignal, ::signalingLost)
            val registered = preferences.getBoolean("registered", false)
            if (registered) {
                activeOrigin = preferences.getString("origin", "").orEmpty()
                if (activeOrigin.isNotEmpty()) {
                    signaling.connectAtStartup(activeOrigin, signalStartup)
                    updateExecutor.execute {
                        runCatching { identity.id }.onFailure {
                            main.post {
                                if (!destroying && ::statusView.isInitialized) {
                                    identityUnavailable = true
                                    signalingRetryPending = false
                                    main.removeCallbacks(autoReconnect)
                                    signaling.stop()
                                    cancelDeviceShortcut()
                                    devices.removeAllViews()
                                    android.widget.Toast.makeText(this@MainActivity, "无法读取本机密钥，请检查系统密钥设置。",
                                        android.widget.Toast.LENGTH_LONG).show()
                                    finish()
                                }
                            }
                        }
                    }
                }
            }
            signalStartup.shutdown()
            buildUi()
            if (registered) showCachedDevices()
            handleDeviceShortcut(intent)
            main.postDelayed(refresh, 5_000)
        } catch (_: Exception) {
            setContentView(label("应用无法安全启动。请检查系统密钥或 WebRTC 组件。", 16f))
        }
    }

    private class StartupMedia(
        val egl: EglBase, val factory: PeerConnectionFactory, val decoders: RemoteVideoDecoderFactory,
    ) {
        fun release() {
            factory.dispose()
            egl.release()
        }
    }

    private fun createStartupMedia(): StartupMedia {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(applicationContext)
            .setEnableInternalTracer(false).createInitializationOptions())
        val context = EglBase.create()
        try {
            val audioDevice = createProbeAudioDeviceModule() ?: remoteAudioDeviceBuilder().createAudioDeviceModule()
            try {
                val decoders = RemoteVideoDecoderFactory(context.eglBaseContext)
                val connectionFactory = PeerConnectionFactory.builder()
                    .apply {
                        setFieldTrials(buildWebRtcFieldTrials(forceReceivePlayoutDelay = forceVideoPlayoutDelay))
                        setAudioDeviceModule(audioDevice)
                    }
                    .setVideoDecoderFactory(decoders)
                    .createPeerConnectionFactory()
                return StartupMedia(context, connectionFactory, decoders)
            } finally {
                audioDevice.release()
            }
        } catch (failure: Throwable) {
            context.release()
            throw failure
        }
    }

    private fun finishMediaStartup(result: Result<StartupMedia>) {
        if (destroying || isFinishing) {
            result.getOrNull()?.release()
            return
        }
        result.mapCatching { attachStartupMedia(it) }.onFailure {
            val message = "音视频初始化失败，请重新打开应用。"
            mediaStartupError = message
            cancelDeviceShortcut()
            status(message)
        }.onSuccess {
            if (shortcutTarget != null) lastDevicesEvent?.let(::connectDeviceShortcut)
            scheduleDesktopOffer(suggestedDesktopOffer)
        }
    }

    private fun attachStartupMedia(media: StartupMedia) {
        egl = media.egl
        factory = media.factory
        decoderFactory = media.decoders
        buildSessionViews()
        renderer.init(egl.eglBaseContext, null)
        observesFirstSwap = observeFirstVideoSwap()
        androidScreenShare = AndroidScreenShare(this, identity, signaling, factory, egl.eglBaseContext,
            origin = { activeOrigin }, canRespond = { foreground && attempt == null && !isFinishing },
            changed = { message ->
                shareScreenButton.text = if (androidScreenShare?.busy() == true) "停止屏幕共享" else "共享本机屏幕"
                status(message)
            })
        shareScreenButton.isEnabled = true
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (::statusView.isInitialized) handleDeviceShortcut(intent)
    }

    private fun handleDeviceShortcut(intent: Intent) {
        val target = DeviceShortcutLaunchActivity.consume(intent) ?: return
        if (attempt != null || reconnectRequest != null) {
            showNotice("请先结束当前连接，再使用桌面快捷方式")
            return
        }
        deviceSettingsDialog?.dismiss()
        cancelDeviceShortcut()
        shortcutPreflightError = deviceShortcutPreflightError(target)
        shortcutPreflightError?.let {
            status(it)
            return
        }
        queueDeviceConnection(target)
    }

    private fun queueDeviceConnection(target: DeviceShortcutTarget) {
        mediaStartupError?.let {
            status(it)
            return
        }
        cancelReconnect()
        main.removeCallbacks(shortcutTimeout)
        shortcutTarget = target
        scheduleDesktopOffer(suggestedDesktopOffer)
        updatePendingConnectionButton()
        status("正在确认电脑在线状态…")
        main.postDelayed(shortcutTimeout, 20_000L)
        resumeSignaling()
        if (signaling.ready) {
            if (target.peer in onlineDeviceIds && lastDevicesEvent != null) {
                lastDevicesEvent?.let(::connectDeviceShortcut)
            } else requestDevicePresence()
        }
    }

    private fun deviceShortcutPreflightError(target: DeviceShortcutTarget): String? =
        when {
            !preferences.getBoolean("registered", false) -> "请先添加本机，再使用桌面快捷方式"
            activeOrigin != target.origin -> "快捷方式与当前服务器不匹配，请切换到对应服务器"
            (signaling.ready && target.peer == identity.id) || identity.quickPermissions(target.origin, target.peer) == null ->
                "电脑的长期授权已失效，请从设备列表重新配对"
            else -> null
        }

    private fun connectDeviceShortcut(event: JSONObject) {
        val target = shortcutTarget ?: return
        if (!foreground || !signaling.ready) return
        deviceShortcutPreflightError(target)?.let {
            cancelDeviceShortcut(it)
            return
        }
        val list = event.optJSONArray("devices") ?: return
        val device = (0 until list.length()).asSequence().mapNotNull(list::optJSONObject)
            .firstOrNull { it.optString("id") == target.peer }
        when {
            device == null -> cancelDeviceShortcut("这台电脑已从服务器移除")
            !device.optBoolean("online") -> cancelDeviceShortcut("电脑当前离线，请开机后再试")
            !mediaReady -> status("电脑已在线，正在准备画面…")
            else -> {
                cancelDeviceShortcut()
                if (!beginRememberedConnection(target.origin, target.peer, deviceName(device))) {
                    status("电脑的长期授权已失效，请从设备列表重新配对")
                }
            }
        }
    }

    private fun cancelDeviceShortcut(message: String? = null) {
        if (shortcutTarget == null) return
        shortcutTarget = null
        main.removeCallbacks(shortcutTimeout)
        updatePendingConnectionButton()
        if (message != null) status(message)
    }

    private fun updatePendingConnectionButton() {
        cancelReconnectButton.text = if (shortcutTarget != null) "取消连接" else "取消重连"
        cancelReconnectButton.visibility =
            if (shortcutTarget != null || reconnectRequest != null) View.VISIBLE else View.GONE
        updateSessionBackCallback()
    }

    private fun scheduleReconnect() {
        if (destroying || !preferences.getBoolean("registered", false)) return
        main.removeCallbacks(autoReconnect)
        signalingRetryPending = true
        main.postDelayed(autoReconnect, reconnectDelayMs)
        reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(10_000L)
    }

    private fun resumeSignaling() {
        if (!signalingRetryPending || activeOrigin.isEmpty() || destroying || identityUnavailable) return
        signalingRetryPending = false
        main.removeCallbacks(autoReconnect)
        // Retry the registered endpoint, never an unsubmitted edit in the server field.
        signaling.connect(activeOrigin)
    }

    private fun signalingLost(recoverable: Boolean) {
        discardDesktopOffer()
        if (androidScreenShare?.busy() == true) androidScreenShare?.stop("信令连接已断开，屏幕共享已结束", relay = false)
        val shortcutFailed = !recoverable && shortcutTarget != null
        if (shortcutFailed) cancelDeviceShortcut()
        if (!recoverable) cancelReconnect()
        val session = attempt
        val peer = activePeerId
        val grant = session?.establishedRememberedPermissions()
        if (recoverable && foreground && miniWindow.entry == null && session != null && !session.tcpOnly && peer != null && grant != null &&
            hasReconnectGrant(activeOrigin, peer, grant, session.fileOnly, session.viewingConnection)) {
            reconnectRequest = ReconnectRequest(
                activeOrigin, peer, session.id, grant, session.viewOnlyOverride, session.fileOnly,
                session.viewingConnection,
                AudioMode.fromFlags(session.lowLatency, session.separateAudio),
                SystemClock.elapsedRealtime() + 30_000L,
            )
            main.removeCallbacks(reconnectTimeout)
            main.postDelayed(reconnectTimeout, 30_000L)
            updatePendingConnectionButton()
        }
        session?.close(notifyPeer = false, reason = "信令连接已断开")
        fileAttempt?.close(notifyPeer = false, reason = "信令连接已断开")
        status(when {
            shortcutFailed -> "无法连接服务器，桌面快捷连接已结束"
            shortcutTarget != null -> "正在重新查找电脑…"
            reconnectRequest?.fileOnly == true -> "信令中断，正在恢复文件传输连接…"
            reconnectRequest != null -> "信令中断，正在重新连接电脑…"
            else -> shortcutPreflightError ?: "服务器连接中断，正在重试…"
        })
        lastDevicesEvent = null
        showCachedDevices()
        scheduleReconnect()
    }

    private fun cancelReconnect(message: String? = null) {
        if (reconnectRequest == null) return
        reconnectRequest = null
        main.removeCallbacks(reconnectTimeout)
        updatePendingConnectionButton()
        if (message != null) status(message)
    }

    private fun resumeAfterSignaling(event: JSONObject) {
        val request = reconnectRequest ?: return
        if (!foreground || activeOrigin != request.origin || SystemClock.elapsedRealtime() >= request.expiresAt ||
            !hasReconnectGrant(request.origin, request.peer, request.permissions, request.fileOnly, request.viewingConnection)) {
            cancelReconnect("自动重连已结束，请从设备列表重新连接")
            return
        }
        val list = event.optJSONArray("devices") ?: return
        val device = (0 until list.length()).asSequence().mapNotNull(list::optJSONObject)
            .firstOrNull { it.optString("id") == request.peer }
        if (device == null) {
            cancelReconnect("远端设备已移除，自动重连已结束")
        } else if (device.optBoolean("online") && attempt == null) {
            begin(request.peer, null, request.permissions, quickConnect = true, recovery = request,
                fileOnly = request.fileOnly, viewingConnection = request.viewingConnection, peerName = deviceName(device))
        }
    }

    private fun hasReconnectGrant(origin: String, peer: String, permissions: SessionPermissions, fileOnly: Boolean,
                                  viewingConnection: Boolean = false): Boolean = when {
        fileOnly -> permissions.files && identity.allowsStandaloneFiles(origin, peer)
        viewingConnection -> permissions == SessionPermissions.viewOnly && identity.quickPermissions(origin, peer) != null
        else -> identity.quickPermissions(origin, peer) == permissions
    }

    private fun buildUi() {
        rootContainer = FrameLayout(this).apply { setBackgroundColor(screenBackground) }

        lobbyView = column(dp(16)).apply { setBackgroundColor(screenBackground) }
        val lobbyHeader = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(2), 0, dp(4))
        }
        lobbyHeader.addView(label(getString(R.string.app_name), 24f).apply {
            setTypeface(null, android.graphics.Typeface.BOLD)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        shareScreenButton = compactLightButton("共享屏幕") { androidScreenShare?.open(lastDevicesEvent) }
        shareScreenButton.isEnabled = false
        lobbyHeader.addView(shareScreenButton, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(6) })
        serverSetupToggleButton = compactLightButton("服务器设置") {
            serverSetupExpanded = !serverSetupExpanded
            syncServerSetupVisibility()
        }
        lobbyHeader.addView(serverSetupToggleButton)
        lobbyView.addView(lobbyHeader)

        statusView = label(if (preferences.getBoolean("registered", false)) "" else "添加本机后即可连接自己的电脑", 13f).apply {
            setTextColor(screenMuted)
            setPadding(0, dp(2), 0, dp(10))
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        lobbyView.addView(statusView)
        cancelReconnectButton = primaryButton("取消重连") {
            if (shortcutTarget != null) cancelDeviceShortcut("已取消桌面快捷连接")
            else cancelReconnect("已取消远程重连")
        }.apply { visibility = View.GONE }
        lobbyView.addView(cancelReconnectButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })
        directFailureButton = button("上次直连诊断", ::showDirectFailure).apply { visibility = View.GONE }
        lobbyView.addView(directFailureButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })
        tcpSessionButton = primaryButton("管理当前独立端口映射") {
            attempt?.takeIf { it.tcpOnly }?.let(::tcpMappingDialog)
        }.apply { visibility = View.GONE }
        lobbyView.addView(tcpSessionButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })

        val panel = column()
        endpoint = field("服务器地址", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI).apply {
            setText(preferences.getString("origin", ""))
        }
        name = field("本机设备名", InputType.TYPE_CLASS_TEXT).apply {
            setText(preferences.getString("name", Build.MODEL.take(40)))
        }
        serverSetupCard = column(dp(14)).apply {
            background = pillDrawable(cardSurface, dp(14).toFloat(), cardBorder)
        }
        serverSetupCard.addView(label("服务器与本机登记", 15f).apply {
            setTypeface(null, android.graphics.Typeface.BOLD)
            setPadding(0, 0, 0, dp(8))
        })
        serverSetupCard.addView(label("服务器", 12.5f).apply { setTextColor(screenMuted) })
        serverSetupCard.addView(endpoint, LinearLayout.LayoutParams(-1, -2).apply {
            topMargin = dp(4); bottomMargin = dp(10)
        })
        serverSetupCard.addView(label("本机名称", 12.5f).apply { setTextColor(screenMuted) })
        serverSetupCard.addView(name, LinearLayout.LayoutParams(-1, -2).apply {
            topMargin = dp(4); bottomMargin = dp(12)
        })
        val actions = row()
        actions.addView(button("连接服务器") { connect() }, weighted().apply { marginEnd = dp(6) })
        actions.addView(primaryButton("添加本机") { enrollmentDialog() }, weighted().apply { marginEnd = dp(6) })
        actions.addView(button("网络代理") { signalProxyDialog() }, weighted())
        serverSetupCard.addView(actions)
        serverSetupCard.addView(button("查看本机设备 ID", ::showLocalDeviceId))
        serverSetupCard.addView(CheckBox(this).apply {
            text = "直连失败后允许服务器中继"
            isChecked = preferences.getBoolean("relay_fallback", false)
            setOnCheckedChangeListener { _, enabled ->
                preferences.edit().putBoolean("relay_fallback", enabled).apply()
            }
        })
        serverSetupCard.addView(label("被控电脑也需开启。只影响新发起的远程桌面连接。", 12f).apply { setTextColor(screenMuted) })
        panel.addView(serverSetupCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) })

        serverSetupExpanded = !preferences.getBoolean("registered", false)
        syncServerSetupVisibility()

        panel.addView(row().apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(label("我的设备", 17f).apply {
                setTypeface(null, android.graphics.Typeface.BOLD)
                setPadding(dp(2), 0, 0, 0)
            }, weighted())
            addView(compactLightButton("添加设备") { editLocalDevice() })
            addView(compactLightButton("检查更新", ::checkAppUpdate))
        })
        devices = column()
        panel.addView(devices)
        val settingsScroll = ScrollView(this).apply { addView(panel); isFillViewport = true }
        lobbyView.addView(settingsScroll, LinearLayout.LayoutParams(-1, 0, 1f))
        rootDecor.fitSystemWindows(lobbyView)
        rootContainer.addView(lobbyView, FrameLayout.LayoutParams(-1, -1))
        setContentView(rootContainer)
        // Let the first device list draw before inflating the keyboard and the session controls.
        rootContainer.viewTreeObserver.addOnPreDrawListener(object : android.view.ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                rootContainer.viewTreeObserver.removeOnPreDrawListener(this)
                lobbyDrawStarted = true
                if (deferredMedia != null) main.post {
                    val result = deferredMedia ?: return@post
                    deferredMedia = null
                    finishMediaStartup(result)
                }
                return true
            }
        })
        window.decorView.post { applyLightSystemBars(!inSession) }
    }

    private fun buildSessionViews() {
        buildFileWorkspace()

        // Fullscreen edge-to-edge viewer container
        viewer = object : FrameLayout(this) {
            override fun onPointerCaptureChange(hasCapture: Boolean) {
                super.onPointerCaptureChange(hasCapture)
                mouseCaptureChanged(this, hasCapture)
            }

            override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
                super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
                if (!gainFocus && mouseLockRequested) release()
            }
        }.apply {
            visibility = View.GONE
            setBackgroundColor(Color.BLACK)
            clipChildren = true
            clipToPadding = true
            setOnTouchListener(::touch)
            setOnGenericMotionListener(::mouse)
            setOnCapturedPointerListener(::capturedMouse)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                // Mouse hover and motion should arrive independently of the display's VSync.
                requestUnbufferedDispatch(InputDevice.SOURCE_CLASS_POINTER or InputDevice.SOURCE_CLASS_POSITION or
                    InputDevice.SOURCE_CLASS_TRACKBALL)
            }
            addOnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob ->
                if (r - l != or - ol || b - t != ob - ot) {
                    main.post {
                        updateRendererLayout()
                        updateKeyboardScreenShift()
                        snapBallInsideBounds()
                        if (virtualTouchpadVisible()) virtualTouchpad.fitInside(viewer.width, viewer.height)
                    }
                }
            }
        }
        val supportsNativeVideo = sessionHdrDecoder() != null || Build.VERSION.SDK_INT >= 29
        renderer = createSessionRenderer().apply {
            contentDescription = "远程 Windows 画面"
            isClickable = false
            isFocusable = false
            if (supportsNativeVideo) {
                // Keep the SDR layer above the decoder until MediaCodec presents a real HDR frame.
                setZOrderMediaOverlay(true)
                if (Build.VERSION.SDK_INT >= 34) {
                    setSurfaceLifecycle(android.view.SurfaceView.SURFACE_LIFECYCLE_FOLLOWS_ATTACHMENT)
                }
            }
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            setEnableHardwareScaler(false)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            renderer.holder.addCallback(object : SurfaceHolder.Callback {
                override fun surfaceCreated(holder: SurfaceHolder) = updateVideoRefreshRate()
                override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
                override fun surfaceDestroyed(holder: SurfaceHolder) = Unit
            })
        }
        if (supportsNativeVideo) {
            hdrViewerSurface = HdrViewerSurface(renderer) { updateVideoRefreshRate() }.also { hdr ->
                viewer.addView(hdr.view, FrameLayout.LayoutParams(-1, -1, Gravity.CENTER))
            }
        }
        viewer.addView(renderer, FrameLayout.LayoutParams(-1, -1, Gravity.CENTER))
        remoteCursor = RemoteCursorView(this, ::cursorViewport).apply {
            sizeMode = CursorSizeMode.fromPref(preferences.getString("cursor_size_mode", null))
        }
        viewer.addView(remoteCursor, FrameLayout.LayoutParams(-1, -1))
        displaySwitchCover = label("", 16f).apply {
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.BLACK)
            isClickable = true
            visibility = View.GONE
        }
        viewer.addView(displaySwitchCover, FrameLayout.LayoutParams(-1, -1))
        connectingOverlay = label("正在连接…", 15f).apply {
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(228, 236, 248))
            background = pillDrawable(Color.argb(195, 18, 24, 35), dp(12).toFloat(), Color.argb(110, 120, 150, 195))
            setPadding(dp(18), dp(10), dp(18), dp(10))
            isClickable = false
            isFocusable = false
            visibility = View.GONE
        }
        viewer.addView(connectingOverlay, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))

        gameOverlay = GameControlsView(
            this,
            inputReady = { attempt?.canInput() == true },
            send = ::sendGameInput,
            save = ::saveGameLayout,
            cancel = ::cancelGameEdit,
            notice = ::showNotice,
            touchDesktop = ::touch,
            mouseDesktop = ::mouse,
        ).apply { visibility = View.GONE }
        viewer.addView(gameOverlay, FrameLayout.LayoutParams(-1, -1))
        virtualGamepad = VirtualGamepadView(
            this,
            inputReady = { attempt?.canInput() == true },
            onStateChanged = { state -> attempt?.sendGamepadState(state) },
        ).apply { visibility = View.GONE }
        viewer.addView(virtualGamepad, FrameLayout.LayoutParams(-1, -1))
        viewerAnnotation = ViewerAnnotationView(this, ::currentViewport) { attempt?.updateViewingInk(it) }
            .apply { visibility = View.GONE }
        viewer.addView(viewerAnnotation, FrameLayout.LayoutParams(-1, -1))

        virtualTouchpad = VirtualTouchpadView(this, ::moveVirtualTouchpad, ::sendVirtualTouchpadButton,
            scroll = { dx, dy ->
                attempt?.sendInput(JSONObject().put("type", "wheel").put("deltaX", dx.toDouble()).put("deltaY", dy.toDouble()))
            },
            finishMotion = { attempt?.finishTouchpadGesture() },
            close = ::closeVirtualTouchpad,
        ).apply { visibility = View.GONE }
        viewer.addView(virtualTouchpad, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.LEFT))

        // Optional compact corner latency HUD (hidden by default so screen is 100% clean)
        miniHud = label("", 11f).apply {
            setTextColor(Color.argb(225, 226, 238, 255))
            background = pillDrawable(Color.argb(145, 16, 22, 32), dp(8).toFloat(), Color.argb(70, 130, 155, 195))
            setPadding(dp(8), dp(3), dp(8), dp(3))
            visibility = View.GONE
        }
        viewer.addView(miniHud, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START).apply {
            leftMargin = dp(10)
            topMargin = dp(8)
        })

        // UU-style floating bottom circular Left/Right mouse buttons (toggled via 显示鼠标按键)
        floatingMouseButtonsEnabled = preferences.getBoolean("show_floating_mouse_buttons", false)
        floatingMouseBar = row().apply {
            gravity = Gravity.CENTER
            visibility = View.GONE
            addView(buildFloatingMouseKey(isRight = false), LinearLayout.LayoutParams(dp(56), dp(56)).apply {
                marginEnd = dp(18)
            })
            addView(buildFloatingMouseKey(isRight = true), LinearLayout.LayoutParams(dp(56), dp(56)))
        }
        viewer.addView(floatingMouseBar, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
            bottomMargin = dp(22)
        })

        // UU-style Right-Side Translucent Control Drawer + Far-Right Vertical Quick Dock
        buildSessionRightDrawer()

        // UU-style draggable translucent floating ball (parked at left edge — zero obstruction of browser tabs/X!)
        val ballSize = dp(46)
        floatingBall = TextView(this).apply {
            text = "≡\n连"
            gravity = Gravity.CENTER
            textSize = 10f
            setLineSpacing(0f, 0.9f)
            setTextColor(Color.argb(240, 240, 246, 255))
            background = pillDrawable(Color.argb(185, 22, 27, 38), ballSize / 2f, Color.argb(150, 110, 148, 220))
            contentDescription = "悬浮球"
            elevation = dp(6).toFloat()
            setupFloatingBallDrag(this)
        }
        viewer.addView(floatingBall, FrameLayout.LayoutParams(ballSize, ballSize, Gravity.TOP or Gravity.START).apply {
            leftMargin = dp(8)
            topMargin = dp(140)
        })

        // Bottom transient banner
        transferView = label("", 12f).apply {
            setTextColor(Color.WHITE)
            background = pillDrawable(Color.argb(210, 20, 27, 38), dp(10).toFloat(), Color.argb(90, 130, 155, 195))
            setPadding(dp(12), dp(6), dp(12), dp(6))
            visibility = View.GONE
        }
        viewer.addView(transferView, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
            bottomMargin = dp(12)
        })

        buildRemoteKeyboard()
        rootContainer.addView(viewer, FrameLayout.LayoutParams(-1, -1))
    }

    private fun buildFileWorkspace() {
        val panel = column(dp(20))
        panel.addView(label("文件传输", 30f))
        filePeerView = label("", 17f).apply { setPadding(0, dp(8), 0, dp(12)) }
        panel.addView(filePeerView)
        fileConnectionView = label("", 15f).apply { setTextColor(screenMuted) }
        panel.addView(fileConnectionView)
        fileReadyView = label("", 14f).apply {
            setTextColor(screenMuted)
            setPadding(0, dp(8), 0, dp(8))
        }
        panel.addView(fileReadyView)
        val actions = row()
        fileSendButton = button("发送文件") { fileAttempt?.let(::filePicker) }.apply { isEnabled = false }
        actions.addView(fileSendButton, weighted())
        folderSendButton = button("发送文件夹") { fileAttempt?.let(::folderPicker) }.apply { visibility = View.GONE }
        actions.addView(folderSendButton, weighted())
        actions.addView(button("返回桌面") {
            if (inSession && attempt != null) {
                fileWorkspace.visibility = View.GONE
                viewer.visibility = View.VISIBLE
            }
        }, weighted())
        actions.addView(button("断开") { (fileAttempt ?: attempt)?.close() }, weighted())
        panel.addView(actions)
        browseFilesButton = button("浏览远端文件") { (fileAttempt ?: attempt)?.let(::browseRemoteFiles) }.apply { visibility = View.GONE }
        panel.addView(browseFilesButton)
        folderCancelButton = button("取消文件夹传输") { (fileAttempt ?: attempt)?.cancelFolder() }.apply { visibility = View.GONE }
        panel.addView(folderCancelButton)
        fileProgressView = label("", 15f).apply {
            setPadding(0, dp(12), 0, 0)
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        panel.addView(fileProgressView)
        fileWorkspace = ScrollView(this).apply {
            setBackgroundColor(screenBackground)
            addView(panel)
            visibility = View.GONE
        }
        rootDecor.fitSystemWindows(panel)
        rootContainer.addView(fileWorkspace, FrameLayout.LayoutParams(-1, -1))
    }

    private fun fileAvailability(available: Boolean) {
        fileReadyView.text = if (available) "可以发送或接收文件" else "等待文件通道"
        refreshFolderButton()
    }

    private fun refreshFolderButton() {
        val session = fileAttempt ?: attempt
        val busy = session?.folderBusy() == true
        fileSendButton.isEnabled = documentPicker == 0 && !busy && session?.canTransfer() == true
        folderSendButton.visibility = if (session?.folderReady() == true) View.VISIBLE else View.GONE
        folderSendButton.isEnabled = documentPicker == 0 && session?.canChooseFolder() == true
        folderCancelButton.visibility = if (busy) View.VISIBLE else View.GONE
        browseFilesButton.visibility = if (session?.canBrowseFiles() == true) View.VISIBLE else View.GONE
        browseFilesButton.isEnabled = documentPicker == 0 && !busy
    }

    private fun showFileWorkspace(peerName: String) {
        hideKeyboard()
        currentFocus?.clearFocus()
        filePeerView.text = peerName
        fileConnectionView.text = ""
        fileProgressView.text = ""
        fileAvailability(false)
        lobbyView.visibility = View.GONE
        if (inSession) viewer.visibility = View.GONE
        fileWorkspace.visibility = View.VISIBLE
    }

    internal open fun createSignaling(identity: DeviceIdentity, onEvent: (JSONObject) -> Unit,
                                      onClosed: (Boolean) -> Unit): Signaling =
        Signaling(identity, onEvent, onClosed)

    protected open fun createSessionRenderer(): SurfaceViewRenderer = SurfaceViewRenderer(this)

    @Suppress("DEPRECATION")
    private fun sessionHdrDecoder(): String? =
        main10HdrDecoder(if (Build.VERSION.SDK_INT >= 30) display else windowManager.defaultDisplay)

    protected open val omitStartBitrateHint: Boolean get() = false

    protected open val forceVideoPlayoutDelay: Boolean get() = false

    protected fun remoteAudioDeviceBuilder(): org.webrtc.audio.JavaAudioDeviceModule.Builder =
        org.webrtc.audio.JavaAudioDeviceModule.builder(this).setAudioAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()
        )

    protected open fun createProbeAudioDeviceModule(): org.webrtc.audio.AudioDeviceModule? = null

    protected open val observeSystemDefaultNetwork: Boolean get() = true

    protected open fun onNetworkHandoffStarted(handle: Long) = Unit

    protected fun observeDefaultNetwork(handle: Long?) {
        if (!foreground) return
        val restartTimer = defaultNetworkChange.observe(handle)
        if (handle == null || restartTimer) attempt?.cancelPendingNetworkHandoff()
        if (!defaultNetworkChange.hasPending || restartTimer) {
            main.removeCallbacks(finishNetworkChange)
            pendingNetworkSession = null
        }
        if (restartTimer) {
            pendingNetworkSession = attempt
            main.postDelayed(finishNetworkChange, 750L)
        }
    }

    private fun startDefaultNetworkObserver() {
        if (!observeSystemDefaultNetwork) return
        val manager = getSystemService(ConnectivityManager::class.java) ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            private var defaultNetwork: Network? = null

            override fun onAvailable(network: Network) {
                if (defaultNetworkCallback !== this || defaultNetwork == network) return
                defaultNetwork = network
                observeDefaultNetwork(null)
            }

            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                if (defaultNetworkCallback !== this || defaultNetwork != network) return
                val physicalDefault = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
                    (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR))
                observeDefaultNetwork(network.networkHandle.takeIf { physicalDefault })
            }

            override fun onLost(network: Network) {
                if (defaultNetworkCallback !== this || defaultNetwork != network) return
                defaultNetwork = null
                observeDefaultNetwork(null)
            }
        }
        defaultNetworkCallback = callback
        try {
            manager.registerDefaultNetworkCallback(callback, main)
        } catch (_: RuntimeException) {
            defaultNetworkCallback = null
        }
    }

    private fun stopDefaultNetworkObserver() {
        defaultNetworkCallback?.let { callback ->
            defaultNetworkCallback = null
            val manager = getSystemService(ConnectivityManager::class.java)
            runCatching { manager?.unregisterNetworkCallback(callback) }
        }
        main.removeCallbacks(finishNetworkChange)
        pendingNetworkSession = null
        defaultNetworkChange.reset()
    }

    private fun setupFloatingBallDrag(ball: TextView) {
        val slop = ViewConfiguration.get(this).scaledTouchSlop.toFloat()
        var downRawX = 0f
        var downRawY = 0f
        var startLeft = 0
        var startTop = 0
        var dragged = false
        ball.setOnTouchListener { v, ev ->
            val lp = v.layoutParams as FrameLayout.LayoutParams
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downRawX = ev.rawX
                    downRawY = ev.rawY
                    startLeft = lp.leftMargin
                    startTop = lp.topMargin
                    dragged = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - downRawX
                    val dy = ev.rawY - downRawY
                    if (!dragged && hypot(dx.toDouble(), dy.toDouble()) > slop) dragged = true
                    if (dragged) {
                        val maxX = (viewer.width - v.width - dp(6)).coerceAtLeast(dp(6))
                        val maxY = (viewer.height - v.height - dp(6)).coerceAtLeast(dp(6))
                        lp.leftMargin = (startLeft + dx.toInt()).coerceIn(dp(6), maxX)
                        lp.topMargin = (startTop + dy.toInt()).coerceIn(dp(6), maxY)
                        v.layoutParams = lp
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!dragged) {
                        toggleToolbar()
                    } else {
                        snapBallInsideBounds()
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun snapBallInsideBounds() {
        if (!::floatingBall.isInitialized || viewer.width <= 0 || viewer.height <= 0) return
        val lp = floatingBall.layoutParams as? FrameLayout.LayoutParams ?: return
        val w = floatingBall.width.takeIf { it > 0 } ?: dp(46)
        val h = floatingBall.height.takeIf { it > 0 } ?: dp(46)
        val margin = dp(8)
        val maxX = (viewer.width - w - margin).coerceAtLeast(margin)
        val maxY = (viewer.height - h - margin).coerceAtLeast(margin)
        lp.leftMargin = if (lp.leftMargin + w / 2 < viewer.width / 2) margin else maxX
        lp.topMargin = lp.topMargin.coerceIn(margin, maxY)
        floatingBall.layoutParams = lp
    }

    private fun keyboardPanelVisible(): Boolean =
        ::quickTypeBar.isInitialized && quickTypeBar.visibility == View.VISIBLE

    private fun toggleQuickTypeBar() {
        if (keyboardPanelVisible()) hideQuickTypeBar() else showQuickTypeBar(KeyboardTab.IME)
    }

    private fun showQuickTypeBar(tab: KeyboardTab = KeyboardTab.IME) {
        if (attempt?.canInput() != true) {
            showBanner("当前会话未开放操控权限")
            return
        }
        closeVirtualGamepad()
        closeVirtualTouchpad()
        release()
        if (toolbarExpanded) toggleToolbar()
        quickTypeBar.visibility = View.VISIBLE
        updateFloatingMouseBarVisibility()
        switchKeyboardTab(tab, forceShowIme = tab == KeyboardTab.IME)
        rootContainer.requestApplyInsets()
        registerGameBack()
    }

    private fun toggleFullKeyboard() {
        if (keyboardPanelVisible() && activeKeyboardTab == KeyboardTab.FULL_PC) hideFullKeyboard() else showFullKeyboard()
    }

    private fun showFullKeyboard() {
        showQuickTypeBar(KeyboardTab.FULL_PC)
    }

    private fun hideFullKeyboard() {
        if (keyboardPanelVisible() && activeKeyboardTab == KeyboardTab.FULL_PC) {
            hideQuickTypeBar()
            return
        }
        fullKeyboardVisible = false
        if (::fullKeyboard.isInitialized) {
            fullKeyboard.releaseAll()
            fullKeyboard.visibility = View.GONE
        }
        if (::fullKeyboardButton.isInitialized) fullKeyboardButton.text = "全功能 PC 键盘"
        updateFloatingMouseBarVisibility()
        clearGameBackIfIdle()
    }

    private fun hideQuickTypeBar() {
        if (!keyboardPanelVisible() && !fullKeyboardVisible) return
        fullKeyboardVisible = false
        if (::fullKeyboard.isInitialized) fullKeyboard.releaseAll()
        if (::quickTypeBar.isInitialized) quickTypeBar.visibility = View.GONE
        if (::quickTypeInput.isInitialized) {
            (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(quickTypeInput.windowToken, 0)
            (quickTypeInput as? RemoteImeField)?.clearInputState() ?: quickTypeInput.text.clear()
            quickTypeInput.clearFocus()
        }
        if (::fullKeyboardButton.isInitialized) fullKeyboardButton.text = "全功能 PC 键盘"
        stickyModifiers.clear()
        refreshModifiers()
        updateKeyboardScreenShift()
        updateFloatingMouseBarVisibility()
        clearGameBackIfIdle()
        if (inSession) enterImmersiveMode()
    }

    private fun switchKeyboardTab(tab: KeyboardTab, forceShowIme: Boolean = false) {
        val prev = activeKeyboardTab
        activeKeyboardTab = tab
        if (prev == KeyboardTab.FULL_PC && tab != KeyboardTab.FULL_PC && ::fullKeyboard.isInitialized) {
            fullKeyboard.releaseAll()
        }
        fullKeyboardVisible = keyboardPanelVisible() && tab == KeyboardTab.FULL_PC
        if (::fullKeyboardButton.isInitialized) {
            fullKeyboardButton.text = if (fullKeyboardVisible) "收起 PC 键盘" else "全功能 PC 键盘"
        }
        if (::imeQuickStripContainer.isInitialized) {
            imeQuickStripContainer.visibility = if (tab == KeyboardTab.IME) View.VISIBLE else View.GONE
        }
        if (::shortcutsGridContainer.isInitialized) {
            shortcutsGridContainer.visibility = if (tab == KeyboardTab.SHORTCUTS) View.VISIBLE else View.GONE
        }
        if (::fullKeyboard.isInitialized) {
            fullKeyboard.visibility = if (tab == KeyboardTab.FULL_PC) View.VISIBLE else View.GONE
        }
        if (::keyboardAlphaButton.isInitialized) {
            keyboardAlphaButton.visibility = if (tab == KeyboardTab.IME) View.GONE else View.VISIBLE
        }
        refreshKeyboardChrome()
        val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
        if (tab == KeyboardTab.IME) {
            if (keyboardPanelVisible() && (forceShowIme || prev != KeyboardTab.IME)) {
                quickTypeInput.requestFocus()
                quickTypeInput.post {
                    if (keyboardPanelVisible() && activeKeyboardTab == KeyboardTab.IME && attempt?.canInput() == true) {
                        imm.showSoftInput(quickTypeInput, InputMethodManager.SHOW_IMPLICIT)
                    }
                }
            }
        } else {
            imm.hideSoftInputFromWindow(quickTypeInput.windowToken, 0)
            (quickTypeInput as? RemoteImeField)?.clearInputState()
            quickTypeInput.clearFocus()
        }
        applyKeyboardInsetOffset()
        quickTypeBar.post { updateKeyboardScreenShift() }
    }

    private fun refreshKeyboardChrome() {
        if (!::quickTypeBar.isInitialized) return
        val alpha = if (keyboardTranslucent && activeKeyboardTab != KeyboardTab.IME) 150 else 238
        quickTypeBar.background = pillDrawable(Color.argb(alpha, 16, 22, 34), dp(12).toFloat(), Color.argb(145, 96, 128, 178))
        for ((tab, btn) in keyboardTabButtons) {
            val selected = tab == activeKeyboardTab
            btn.background = pillDrawable(
                fill = if (selected) Color.rgb(49, 98, 168) else Color.argb(200, 32, 44, 66),
                radius = dp(8).toFloat(),
                stroke = if (selected) Color.rgb(142, 198, 255) else Color.argb(90, 125, 152, 195),
            )
            btn.setTextColor(if (selected) Color.WHITE else Color.rgb(198, 212, 232))
        }
        if (::keyboardAlphaButton.isInitialized) {
            keyboardAlphaButton.background = pillDrawable(
                fill = if (keyboardTranslucent) Color.rgb(49, 98, 168) else Color.argb(200, 32, 44, 66),
                radius = dp(8).toFloat(),
                stroke = if (keyboardTranslucent) Color.rgb(142, 198, 255) else Color.argb(90, 125, 152, 195),
            )
        }
    }

    private fun applyKeyboardInsetOffset() {
        if (!::quickTypeBar.isInitialized) return
        val bottom = if (activeKeyboardTab == KeyboardTab.IME) {
            maxOf(imeBottomInsetPx, systemBottomInsetPx)
        } else {
            systemBottomInsetPx
        }
        quickTypeBar.translationY = -bottom.toFloat()
        updateKeyboardScreenShift()
    }

    private fun updateKeyboardInsets(insets: WindowInsets? = rootContainer.rootWindowInsets) {
        if (!keyboardPanelVisible() || viewer.height <= 0) return
        val visible = Rect()
        viewer.getWindowVisibleDisplayFrame(visible)
        val location = IntArray(2)
        viewer.getLocationOnScreen(location)
        val viewerBottom = location[1] + viewer.height
        val coveredBottom = if (visible.height() > 0) (viewerBottom - visible.bottom).coerceAtLeast(0) else 0
        val imeBottom: Int
        val systemBottom: Int
        if (Build.VERSION.SDK_INT >= 30 && insets != null) {
            val windowBottom = windowManager.currentWindowMetrics.bounds.bottom
            val belowViewer = (windowBottom - viewerBottom).coerceAtLeast(0)
            imeBottom = maxOf(coveredBottom, insets.getInsets(WindowInsets.Type.ime()).bottom - belowViewer)
            systemBottom = (insets.getInsets(WindowInsets.Type.systemBars()).bottom - belowViewer).coerceAtLeast(0)
        } else {
            imeBottom = coveredBottom
            systemBottom = 0
        }
        if (imeBottom == imeBottomInsetPx && systemBottom == systemBottomInsetPx) return
        imeBottomInsetPx = imeBottom
        systemBottomInsetPx = systemBottom
        applyKeyboardInsetOffset()
    }

    private fun updateKeyboardScreenShift() {
        if (!::viewer.isInitialized || !::touchEngine.isInitialized) return
        val nextShift = if (keyboardPanelVisible() && miniWindow.entry == null &&
            viewer.width > 0 && viewer.height > 0) {
            val (fw, fh) = viewportFrameSize()
            val baseVp = touchEngine.computeBaseViewport(viewer.width, viewer.height, fw, fh)
            val kbHeight = if (quickTypeBar.height > 0) {
                (viewer.height - (quickTypeBar.top + quickTypeBar.translationY)).coerceAtLeast(0f)
            } else {
                (if (activeKeyboardTab == KeyboardTab.IME) maxOf(imeBottomInsetPx, systemBottomInsetPx) else systemBottomInsetPx).toFloat()
            }
            if (baseVp != null && kbHeight > 0f) {
                val cursorNormY = cursorPredictor.displayPosition(canPredictCursor(), SystemClock.uptimeMillis())?.y
                val anchorNormY = cursorNormY ?: lastViewerAnchorNormY
                val anchorY = anchorNormY?.let { baseVp.top + it.coerceIn(0f, 1f) * baseVp.height }
                computeKeyboardShiftY(
                    viewerHeight = viewer.height,
                    keyboardHeightPx = kbHeight,
                    frameBottomPx = baseVp.top + baseVp.height,
                    anchorYPx = anchorY,
                )
            } else 0f
        } else 0f
        if (kotlin.math.abs(touchEngine.keyboardShiftY - nextShift) > 0.5f) {
            touchEngine.setKeyboardShiftY(nextShift)
            applyViewportTransform()
        }
    }

    private fun sendQuickTypeText(): Boolean {
        val active = attempt?.takeIf { it.canInput() } ?: return false
        val editable = quickTypeInput.editableText
        if (BaseInputConnection.getComposingSpanStart(editable) >= 0) return false
        val text = editable.toString()
        if (isImeEnterCommit(text)) {
            if (!active.sendKeyCombo(listOf("Enter"))) return false
            editable.clear()
            return true
        }
        for (chunk in committedTextChunks(text)) {
            if (!active.sendInput(JSONObject().put("type", "text").put("text", chunk))) return false
            editable.delete(0, chunk.length)
        }
        return true
    }

    private fun updateRendererLayout() {
        if (!::viewer.isInitialized || !::renderer.isInitialized) return
        val vw = viewer.width
        val vh = viewer.height
        val (fw, fh) = viewportFrameSize()
        if (vw <= 0 || vh <= 0 || fw <= 0 || fh <= 0) return
        val fit = if (miniWindow.entry != null) DisplayFitMode.FIT else touchEngine.fitMode
        val (targetW, targetH) = touchEngine.computeFittedSize(vw, vh, fw, fh, fit) ?: return
        val lp = renderer.layoutParams as? FrameLayout.LayoutParams
        if (lp == null || lp.width != targetW || lp.height != targetH) {
            renderer.layoutParams = FrameLayout.LayoutParams(targetW, targetH, Gravity.CENTER)
        }
        applyViewportTransform(targetW, targetH)
    }

    private fun applyViewportTransform(targetW: Int = renderer.width, targetH: Int = renderer.height) {
        if (targetW > 0 && targetH > 0) {
            renderer.pivotX = targetW / 2f
            renderer.pivotY = targetH / 2f
        }
        val miniature = miniWindow.entry != null
        if (!miniature) currentViewport()
        renderer.scaleX = if (miniature) 1f else touchEngine.zoom
        renderer.scaleY = if (miniature) 1f else touchEngine.zoom
        renderer.translationX = if (miniature) 0f else touchEngine.panX
        renderer.translationY = if (miniature) 0f else (touchEngine.panY + touchEngine.keyboardShiftY)
        hdrViewerSurface?.syncViewport()
        viewerAnnotation.invalidate()
        remoteCursor.updateViewport()
        if (pendingTouchpadCenter != null) refreshCursor()
    }

    private fun viewportFrameSize(): Pair<Int, Int> =
        stableVideoViewport.size ?: frameSize

    private fun currentViewport(): VideoViewport? {
        val (width, height) = viewportFrameSize()
        return touchEngine.computeViewport(viewer.width, viewer.height, width, height)
    }

    private fun cursorViewport(): VideoViewport? {
        if (miniWindow.entry == null) return currentViewport()
        val (frameWidth, frameHeight) = viewportFrameSize()
        val (width, height) = touchEngine.computeFittedSize(viewer.width, viewer.height, frameWidth,
            frameHeight, DisplayFitMode.FIT) ?: return null
        return VideoViewport((viewer.width - width) / 2f, (viewer.height - height) / 2f, width.toFloat(), height.toFloat())
    }

    private fun canPredictCursor(): Boolean {
        val active = attempt ?: return false
        return active.canInput() && cursorFrameGate == null && displaySwitchCover.visibility != View.VISIBLE &&
            miniWindow.entry == null && !gameOverlay.isEditing && !virtualGamepadVisible
    }

    private fun setCursorEnabled(enabled: Boolean) {
        main.removeCallbacks(cursorPredictionExpiry)
        main.removeCallbacks(cursorGateFallback)
        cursorFrameGate = if (enabled) Any() else null
        pendingTouchpadCenter = if (enabled && touchEngine.mode == TouchMode.TOUCHPAD) TouchpadCenter.LOCAL else null
        cursorPredictor.setEnabled(enabled)
        remoteCursor.clearBitmaps()
        remoteCursor.position = null
        if (enabled) main.postDelayed(cursorGateFallback, 250L)
    }

    private fun predictCursorAbsolute(x: Float, y: Float) {
        if (!canPredictCursor()) return
        if (cursorPredictor.predictAbsolute(x, y, SystemClock.uptimeMillis())) refreshCursor()
    }

    private fun touchpadCursorCoordinates(): Pair<Float, Float>? {
        if (touchEngine.mode != TouchMode.TOUCHPAD || !canPredictCursor()) return null
        return cursorPredictor.displayPosition(true, SystemClock.uptimeMillis())?.let { it.x to it.y }
    }

    private fun endCursorPrediction() {
        main.removeCallbacks(cursorPredictionExpiry)
        pendingTouchpadCenter = null
        cursorPredictor.clearPrediction()
        refreshCursor()
    }

    private fun pointerMoveInsets(): PointerInsets {
        if (!::viewer.isInitialized || viewer.width <= 0 || viewer.height <= 0) return PointerInsets()
        val right = if (toolbarExpanded && ::toolbarPanel.isInitialized &&
            toolbarPanel.visibility == View.VISIBLE && toolbarPanel.width > 0) {
            toolbarPanel.width.toFloat().coerceAtLeast(0f)
        } else 0f
        val quickBottom = if (keyboardPanelVisible() && quickTypeBar.height > 0) {
            (viewer.height - (quickTypeBar.top + quickTypeBar.translationY)).coerceAtLeast(0f)
        } else 0f
        return PointerInsets(right = right, bottom = quickBottom)
    }

    private fun applyPendingTouchpadCenter() {
        val center = pendingTouchpadCenter ?: return
        val active = attempt ?: return
        if (mouseLockSession != null) return
        val (fw, fh) = viewportFrameSize()
        val (cx, cy) = touchEngine.unobstructedCenter(viewer.width, viewer.height, pointerMoveInsets())
        val target = touchEngine.screenToNormalized(cx, cy,
            viewer.width, viewer.height, fw, fh, clampAlways = true) ?: return
        if (!cursorPredictor.setTouchpadPosition(target.first, target.second)) return
        pendingTouchpadCenter = null
        if (center == TouchpadCenter.SYNC_HOST && !active.sendInput(point("move", target))) {
            cursorPredictor.clearPrediction()
        }
    }

    private fun refreshCursor() {
        main.removeCallbacks(cursorPredictionExpiry)
        val visible = cursorFrameGate == null && displaySwitchCover.visibility != View.VISIBLE
        if (!visible) {
            remoteCursor.position = null
            return
        }
        val now = SystemClock.uptimeMillis()
        val predicting = canPredictCursor()
        if (predicting) applyPendingTouchpadCenter()
        remoteCursor.position = cursorPredictor.displayPosition(predicting, now)
        if (predicting) {
            cursorPredictor.remainingMillis(now)?.let { main.postDelayed(cursorPredictionExpiry, it) }
        }
    }

    private fun buildFloatingMouseKey(isRight: Boolean): View {
        val btn = object : View(this) {
            private var pressedVisual = false
            private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
            private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.STROKE
                strokeWidth = dp(2).toFloat()
            }
            private val accentPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.rgb(59, 116, 246)
                style = Paint.Style.FILL
            }
            private val mouseRect = RectF()
            private val keyRect = RectF()

            fun setVisualPressed(down: Boolean) {
                if (pressedVisual == down) return
                pressedVisual = down
                scaleX = if (down) 0.92f else 1f
                scaleY = if (down) 0.92f else 1f
                invalidate()
            }

            override fun onDraw(canvas: Canvas) {
                val cx = width / 2f
                val cy = height / 2f
                val radius = minOf(width, height) / 2f - dp(1)
                bgPaint.color = if (pressedVisual) Color.argb(230, 44, 52, 68) else Color.argb(175, 28, 33, 43)
                canvas.drawCircle(cx, cy, radius, bgPaint)
                strokePaint.strokeWidth = dp(1).toFloat()
                strokePaint.color = if (pressedVisual) Color.argb(220, 120, 170, 255) else Color.argb(95, 255, 255, 255)
                canvas.drawCircle(cx, cy, radius, strokePaint)

                // Draw UU-style minimal mouse glyph with highlighted left/right half
                val mw = dp(19).toFloat()
                val mh = dp(26).toFloat()
                mouseRect.set(cx - mw / 2f, cy - mh / 2f, cx + mw / 2f, cy + mh / 2f)
                val splitY = mouseRect.top + mh * 0.44f
                val corner = mw / 2f

                // Highlighted half button at top-left or top-right
                canvas.save()
                if (isRight) {
                    canvas.clipRect(cx, mouseRect.top, mouseRect.right, splitY)
                } else {
                    canvas.clipRect(mouseRect.left, mouseRect.top, cx, splitY)
                }
                keyRect.set(mouseRect.left, mouseRect.top, mouseRect.right, mouseRect.bottom)
                canvas.drawRoundRect(keyRect, corner, corner, accentPaint)
                canvas.restore()

                // Mouse body outline & divider lines
                strokePaint.strokeWidth = dp(2).toFloat()
                strokePaint.color = Color.argb(235, 236, 242, 250)
                canvas.drawRoundRect(mouseRect, corner, corner, strokePaint)
                canvas.drawLine(mouseRect.left, splitY, mouseRect.right, splitY, strokePaint)
                canvas.drawLine(cx, mouseRect.top, cx, splitY, strokePaint)
            }
        }
        btn.contentDescription = if (isRight) "屏幕鼠标右键" else "屏幕鼠标左键"
        val buttonIndex = if (isRight) 2 else 0
        var held = false
        btn.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    if (!held) {
                        held = true
                        btn.setVisualPressed(true)
                        sendFloatingMouseButton(buttonIndex, down = true)
                    }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (held) {
                        held = false
                        btn.setVisualPressed(false)
                        sendFloatingMouseButton(buttonIndex, down = false)
                    }
                    true
                }
                else -> true
            }
        }
        return btn
    }

    private fun sendFloatingMouseButton(button: Int, down: Boolean) {
        val active = attempt?.takeIf { it.canInput() } ?: return
        if (down) {
            val target = touchpadCursorCoordinates()
            if (target != null) active.sendInput(point("move", target))
        }
        active.sendInput(JSONObject().put("type", "relbutton").put("button", button).put("down", down))
    }

    private fun updateFloatingMouseBarVisibility() {
        if (!::floatingMouseBar.isInitialized) return
        val visible = floatingMouseButtonsEnabled && inSession && attempt?.canInput() == true &&
            !keyboardPanelVisible() && !virtualGamepadVisible && !virtualTouchpadVisible() &&
            !gameOverlayVisible && !gameOverlay.isEditing && miniWindow.entry == null
        floatingMouseBar.visibility = if (visible) View.VISIBLE else View.GONE
    }

    private fun drawerLeftRoundedDrawable(fill: Int, radius: Float, stroke: Int) = GradientDrawable().apply {
        setColor(fill)
        cornerRadii = floatArrayOf(radius, radius, 0f, 0f, 0f, 0f, radius, radius)
        setStroke(1, stroke)
    }

    private fun drawerCard(paddingH: Int = dp(12), paddingV: Int = dp(10)) = column().apply {
        background = pillDrawable(Color.rgb(38, 43, 53), dp(14).toFloat(), Color.argb(75, 130, 150, 185))
        setPadding(paddingH, paddingV, paddingH, paddingV)
    }

    private fun drawerDivider() = View(this).apply {
        setBackgroundColor(Color.argb(55, 165, 180, 208))
    }

    private fun drawerSectionTitle(text: String) = TextView(this).apply {
        this.text = text
        textSize = 12f
        setTextColor(Color.rgb(154, 165, 184))
        setPadding(dp(4), dp(10), dp(4), dp(6))
    }

    private fun drawerNavRow(title: String, subtitleView: TextView? = null, trailingText: String = "›", action: () -> Unit): LinearLayout {
        val container = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(13), dp(14), dp(13))
            isClickable = true
            isFocusable = true
            setOnClickListener { action() }
        }
        container.addView(TextView(this).apply {
            text = title
            textSize = 14.5f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        if (subtitleView != null) {
            container.addView(subtitleView, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(6) })
        }
        container.addView(TextView(this).apply {
            text = trailingText
            textSize = 16f
            setTextColor(Color.rgb(138, 150, 170))
        })
        return container
    }

    private fun drawerTileButton(title: String, fill: Int = Color.rgb(43, 48, 59), stroke: Int = Color.argb(65, 140, 160, 195), action: () -> Unit) = Button(this).apply {
        text = title
        textSize = 12f
        isAllCaps = false
        gravity = Gravity.CENTER
        setLineSpacing(dp(2).toFloat(), 1f)
        setTextColor(Color.WHITE)
        background = pillDrawable(fill, dp(13).toFloat(), stroke)
        minHeight = dp(58)
        minimumHeight = dp(58)
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(4), dp(8), dp(4), dp(8))
        setOnClickListener { action() }
    }

    private fun drawerPillToggleButton(title: String, active: Boolean = false, action: () -> Unit) = Button(this).apply {
        text = title
        textSize = 12f
        isAllCaps = false
        setTextColor(Color.WHITE)
        background = pillDrawable(
            fill = if (active) brandBlue else Color.rgb(55, 62, 76),
            radius = dp(16).toFloat(),
            stroke = if (active) Color.rgb(96, 152, 255) else Color.argb(75, 145, 160, 190),
        )
        minHeight = dp(32)
        minimumHeight = dp(32)
        minWidth = dp(56)
        minimumWidth = dp(56)
        setPadding(dp(12), dp(5), dp(12), dp(5))
        setOnClickListener { action() }
    }

    private fun stylePillToggle(btn: Button, active: Boolean) {
        btn.background = pillDrawable(
            fill = if (active) brandBlue else Color.rgb(55, 62, 76),
            radius = dp(16).toFloat(),
            stroke = if (active) Color.rgb(96, 152, 255) else Color.argb(75, 145, 160, 190),
        )
        btn.setTextColor(if (active) Color.WHITE else Color.rgb(218, 226, 238))
    }

    private fun drawerQuickDockButton(title: String, action: () -> Unit) = Button(this).apply {
        text = title
        textSize = 11f
        isAllCaps = false
        gravity = Gravity.CENTER
        setLineSpacing(0f, 1.05f)
        setTextColor(Color.rgb(214, 222, 236))
        background = pillDrawable(Color.TRANSPARENT, dp(10).toFloat(), Color.TRANSPARENT)
        minHeight = dp(44)
        minimumHeight = dp(44)
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(4), dp(8), dp(4), dp(8))
        setOnClickListener { action() }
    }

    private fun buildSubPageHeader(title: String): LinearLayout {
        val bar = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(2), 0, dp(10))
        }
        bar.addView(Button(this).apply {
            text = "‹ 返回"
            textSize = 13f
            isAllCaps = false
            setTextColor(Color.rgb(210, 222, 242))
            background = pillDrawable(Color.rgb(38, 43, 53), dp(10).toFloat(), Color.argb(65, 130, 150, 185))
            minHeight = dp(34)
            minimumHeight = dp(34)
            minWidth = 0
            minimumWidth = 0
            setPadding(dp(10), dp(4), dp(12), dp(4))
            setOnClickListener { switchDrawerPage(DrawerPage.MAIN) }
        })
        bar.addView(TextView(this).apply {
            text = title
            textSize = 16f
            setTypeface(null, android.graphics.Typeface.BOLD)
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = dp(48) })
        return bar
    }

    private fun buildSessionRightDrawer() {
        toolbarPanel = row().apply {
            visibility = View.GONE
            isClickable = true
            isFocusable = true
            elevation = dp(10).toFloat()
        }

        // Left translucent frosted drawer column
        val drawerContainer = column().apply {
            background = drawerLeftRoundedDrawable(Color.argb(240, 26, 30, 38), dp(18).toFloat(), Color.argb(95, 118, 140, 178))
            setPadding(dp(12), dp(12), dp(12), dp(12))
            isClickable = true
        }

        // --- Sub-Page 0: MAIN (操作主页, matching Screenshots 3 & 4) ---
        val mainPage = column()

        // Connection & quality status capsule (preserves 链路 RTT and 实际 WxH for diagnostics & tests)
        val statusCard = drawerCard(dp(10), dp(8))
        sessionStatusView = label("正在连接", 11.5f).apply {
            setTextColor(Color.rgb(236, 242, 250))
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
        }
        qualityView = label("", 10.5f).apply {
            setTextColor(Color.rgb(156, 172, 196))
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
        }
        statusCard.addView(sessionStatusView)
        statusCard.addView(qualityView, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(2) })
        mainPage.addView(statusCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })

        // Top 4 large rounded square tiles: 断开 | 竖屏/横屏 | 声音 | 仅观看
        val disconnectButton = drawerTileButton("断开", Color.rgb(92, 39, 46), Color.rgb(156, 65, 76)) { attempt?.close() }
        orientButton = drawerTileButton("竖屏") { toggleOrientation() }
        audioButton = drawerTileButton("声音", brandBlue, Color.rgb(106, 158, 255)) { toggleAudioMute() }
        viewOnlyButton = drawerTileButton("仅观看") { toggleViewOnly() }
        val topTiles = row().apply { gravity = Gravity.CENTER_VERTICAL }
        listOf(disconnectButton, orientButton, audioButton, viewOnlyButton).forEachIndexed { idx, tile ->
            topTiles.addView(tile, LinearLayout.LayoutParams(0, dp(58), 1f).apply {
                if (idx > 0) marginStart = dp(6)
            })
        }
        mainPage.addView(topTiles, LinearLayout.LayoutParams(-1, -2))

        // Viewing-mode annotation controls (shown only when viewing)
        annotationButton = drawerTileButton("批注", brandBlue, Color.rgb(106, 158, 255)) { setAnnotating(!annotating) }.apply {
            minHeight = dp(42)
            minimumHeight = dp(42)
            visibility = View.GONE
        }
        clearAnnotationButton = drawerTileButton("清除批注") { viewerAnnotation.clear() }.apply {
            minHeight = dp(42)
            minimumHeight = dp(42)
            visibility = View.GONE
        }
        drawerAnnotationRow = row().apply {
            visibility = View.GONE
            addView(annotationButton, LinearLayout.LayoutParams(0, dp(42), 1f))
            addView(clearAnnotationButton, LinearLayout.LayoutParams(0, dp(42), 1f).apply { marginStart = dp(6) })
        }
        mainPage.addView(drawerAnnotationRow, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })

        // "操作" control section (hidden completely in view-only mode)
        drawerControlSection = column()
        drawerControlSection.addView(drawerSectionTitle("操作"))

        // Card 1: 按键映射 (启用游戏键 + 编辑键位)
        val gameCard = drawerCard(dp(12), dp(10))
        val gameRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        gameRow.addView(TextView(this).apply {
            text = "按键映射"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        gameButton = drawerPillToggleButton("游戏键", active = false) { toggleGameOverlay() }
        val gameEditButton = drawerPillToggleButton("编辑键位", active = false) { editGameLayout() }
        gameRow.addView(gameButton, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(6) })
        gameRow.addView(gameEditButton)
        gameCard.addView(gameRow)
        drawerControlSection.addView(gameCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })

        // Card 2: 3-segment direct touch mode picker (屏幕触控 | 鼠标指针 | 多点触控) + 显示鼠标按键 toggle
        val pointerCard = drawerCard(dp(10), dp(10))
        val modeTrack = row().apply {
            background = pillDrawable(Color.rgb(24, 28, 36), dp(11).toFloat(), Color.argb(60, 120, 140, 175))
            setPadding(dp(3), dp(3), dp(3), dp(3))
        }
        fun makeSegment(title: String, target: TouchMode) = Button(this).apply {
            text = title
            textSize = 12f
            isAllCaps = false
            setTextColor(Color.rgb(198, 208, 224))
            background = pillDrawable(Color.TRANSPARENT, dp(9).toFloat(), Color.TRANSPARENT)
            minHeight = dp(38)
            minimumHeight = dp(38)
            minWidth = 0
            minimumWidth = 0
            setPadding(dp(4), dp(6), dp(4), dp(6))
            setOnClickListener { selectTouchMode(target) }
        }
        touchDirectButton = makeSegment("屏幕触控", TouchMode.DIRECT)
        touchPointerButton = makeSegment("鼠标指针", TouchMode.TOUCHPAD)
        touchNativeButton = makeSegment("多点触控", TouchMode.NATIVE_TOUCH)
        modeButton = touchPointerButton
        modeTrack.addView(touchDirectButton, LinearLayout.LayoutParams(0, dp(38), 1f))
        modeTrack.addView(touchPointerButton, LinearLayout.LayoutParams(0, dp(38), 1f))
        modeTrack.addView(touchNativeButton, LinearLayout.LayoutParams(0, dp(38), 1f))
        pointerCard.addView(modeTrack, LinearLayout.LayoutParams(-1, -2))

        pointerCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply {
            topMargin = dp(10)
            bottomMargin = dp(8)
        })
        val mouseBtnsRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(4), dp(2), dp(2), dp(2))
        }
        mouseBtnsRow.addView(TextView(this).apply {
            text = "显示鼠标按键"
            textSize = 13.5f
            setTextColor(Color.rgb(232, 238, 248))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        floatingMouseToggleButton = drawerPillToggleButton(
            if (floatingMouseButtonsEnabled) "已开启" else "已关闭",
            active = floatingMouseButtonsEnabled,
        ) {
            floatingMouseButtonsEnabled = !floatingMouseButtonsEnabled
            preferences.edit().putBoolean("show_floating_mouse_buttons", floatingMouseButtonsEnabled).apply()
            floatingMouseToggleButton.text = if (floatingMouseButtonsEnabled) "已开启" else "已关闭"
            stylePillToggle(floatingMouseToggleButton, floatingMouseButtonsEnabled)
            updateFloatingMouseBarVisibility()
            showBanner(if (floatingMouseButtonsEnabled) "已显示屏幕左右鼠标键" else "已隐藏屏幕左右鼠标键")
        }
        mouseBtnsRow.addView(floatingMouseToggleButton)
        pointerCard.addView(mouseBtnsRow)
        drawerControlSection.addView(pointerCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })
        mainPage.addView(drawerControlSection)

        // Grouped navigation card: 显示 > | 安全 > | 外设 > | 更多 (Button exact text "更多")
        val navCard = drawerCard(0, 0)
        drawerDisplaySubtitle = TextView(this).apply {
            text = "自动"
            textSize = 12f
            setTextColor(Color.rgb(148, 162, 186))
        }
        navCard.addView(drawerNavRow("显示", drawerDisplaySubtitle) { switchDrawerPage(DrawerPage.DISPLAY) })
        val secDivider = drawerDivider()
        val secRow = drawerNavRow("安全", TextView(this).apply {
            text = "防窥 · 电源"
            textSize = 12f
            setTextColor(Color.rgb(148, 162, 186))
        }) { switchDrawerPage(DrawerPage.SECURITY) }
        drawerSecurityNavRow = column().apply {
            addView(secDivider, LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
            addView(secRow)
        }
        navCard.addView(drawerSecurityNavRow)

        val perDivider = drawerDivider()
        val perRow = drawerNavRow("外设", TextView(this).apply {
            text = "触控板 · 手柄"
            textSize = 12f
            setTextColor(Color.rgb(148, 162, 186))
        }) { switchDrawerPage(DrawerPage.PERIPHERALS) }
        drawerPeripheralsNavRow = column().apply {
            addView(perDivider, LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
            addView(perRow)
        }
        navCard.addView(drawerPeripheralsNavRow)

        navCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        // Keep exact android.widget.Button with text "更多" for both clean UX and automated test hooks
        val moreButton = Button(this).apply {
            text = "更多"
            textSize = 14.5f
            isAllCaps = false
            gravity = Gravity.START or Gravity.CENTER_VERTICAL
            setTextColor(Color.rgb(240, 244, 250))
            background = pillDrawable(Color.TRANSPARENT, dp(10).toFloat(), Color.TRANSPARENT)
            minHeight = dp(46)
            minimumHeight = dp(46)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            setOnClickListener { moreToolsDialog() }
        }
        navCard.addView(moreButton, LinearLayout.LayoutParams(-1, -2))
        mainPage.addView(navCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })

        // Bottom standalone card: 系统快捷操作 > (matching Screenshot 4)
        drawerQuickActionsCard = drawerCard(0, 0).apply {
            addView(drawerNavRow("系统快捷操作", TextView(this@MainActivity).apply {
                text = "任务管理器等"
                textSize = 12f
                setTextColor(Color.rgb(148, 162, 186))
            }) { attempt?.let(::quickSystemActionsDialog) })
        }
        mainPage.addView(drawerQuickActionsCard, LinearLayout.LayoutParams(-1, -2))

        // --- Sub-Page 1: DISPLAY (显示二级页, matching Screenshot 6) ---
        val displayPage = column().apply { visibility = View.GONE }
        displayPage.addView(buildSubPageHeader("显示"))
        displayPage.addView(drawerSectionTitle("清晰度"))
        drawerDisplayQualityRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        displayPage.addView(HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            addView(drawerDisplayQualityRow)
        }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })

        displayPage.addView(drawerSectionTitle("多显示屏管理"))
        drawerDisplayMonitorList = drawerCard(dp(10), dp(6))
        displayPage.addView(drawerDisplayMonitorList, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })

        val displaySettingsCard = drawerCard(0, 0)
        displaySettingsCard.addView(drawerNavRow("分辨率、帧率与色彩") { customQualityDialog() })
        displaySettingsCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        val fitRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        fitRow.addView(TextView(this).apply {
            text = "画面适配"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        fitButton = drawerPillToggleButton("适应", active = false) { toggleFitMode() }
        fitRow.addView(fitButton)
        displaySettingsCard.addView(fitRow)

        drawerDisplayScreenModeRow = column().apply {
            addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
            addView(drawerNavRow("调整主屏分辨率") { attempt?.let(::screenModesDialog) })
        }
        displaySettingsCard.addView(drawerDisplayScreenModeRow)

        displaySettingsCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        drawerDisplayCursorValue = TextView(this).apply {
            text = remoteCursor.sizeMode.label
            textSize = 12f
            setTextColor(Color.rgb(148, 162, 186))
        }
        displaySettingsCard.addView(drawerNavRow("远程光标大小", drawerDisplayCursorValue) { cursorSizeDialog() })

        drawerDisplayVirtualRow = column().apply {
            addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
            addView(drawerNavRow("切换使用虚拟屏 / 超级屏") { attempt?.let(::virtualDisplayDialog) })
        }
        displaySettingsCard.addView(drawerDisplayVirtualRow)

        displaySettingsCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        displaySettingsCard.addView(drawerNavRow("重置画面缩放") {
            touchEngine.resetZoom()
            applyViewportTransform()
            showBanner("画面缩放已重置为 1.0x")
        })
        displayPage.addView(displaySettingsCard)

        // --- Sub-Page 2: SECURITY (安全二级页) ---
        val securityPage = column().apply { visibility = View.GONE }
        securityPage.addView(buildSubPageHeader("安全"))
        val secCard = drawerCard(0, 0)
        val privacyRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        privacyRow.addView(TextView(this).apply {
            text = "电脑防窥屏"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        privacyButton = drawerPillToggleButton("防窥", active = false) { togglePrivacy() }
        privacyRow.addView(privacyButton)
        secCard.addView(privacyRow)
        secCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        secCard.addView(drawerNavRow("防窥画质（分辨率、帧率）") {
            customQualityDialog(privacy = true)
        })
        secCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        secCard.addView(drawerNavRow("远端电源管理", TextView(this).apply {
            text = "锁屏 · 重启 · 关机"
            textSize = 12f
            setTextColor(Color.rgb(148, 162, 186))
        }) { powerDialog() })
        secCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        secCard.addView(drawerNavRow("发送 Ctrl+Alt+Del") {
            val active = attempt
            if (active != null && active.sendPowerAction("cad")) {
                showBanner("已发送 Ctrl+Alt+Del")
            } else {
                showBanner("当前无法发送安全注意序列")
            }
        })
        drawerWindowsSignIn = drawerNavRow("一键解锁") {
            requestWindowsSignIn()
        }.also {
            it.visibility = if (attempt?.canSignInToWindows() == true) View.VISIBLE else View.GONE
            secCard.addView(it)
        }
        secCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        val hostMuteRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        hostMuteRow.addView(TextView(this).apply {
            text = "被控电脑扬声器静音"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        drawerHostMuteBtn = drawerPillToggleButton("切换", active = false) {
            val active = attempt
            if (active != null && active.isHostOutputMuteAvailable() && active.toggleHostOutputMute()) {
                showBanner("等待被控电脑确认静音设置…")
            } else {
                showBanner("当前会话暂不支持控制被控端静音")
            }
        }
        hostMuteRow.addView(drawerHostMuteBtn)
        secCard.addView(hostMuteRow)
        securityPage.addView(secCard)

        // --- Sub-Page 3: PERIPHERALS (外设二级页) ---
        val peripheralsPage = column().apply { visibility = View.GONE }
        peripheralsPage.addView(buildSubPageHeader("外设"))
        val perCard = drawerCard(0, 0)
        val touchpadRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        touchpadRow.addView(TextView(this).apply {
            text = "虚拟触控板"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        drawerTouchpadToggleBtn = drawerPillToggleButton("开启", active = false) {
            val active = attempt ?: return@drawerPillToggleButton
            if (virtualTouchpadVisible()) closeVirtualTouchpad() else openVirtualTouchpad(active)
            refreshDrawerDynamicState()
        }
        touchpadRow.addView(drawerTouchpadToggleBtn)
        perCard.addView(touchpadRow)

        perCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        val gamepadRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        gamepadRow.addView(TextView(this).apply {
            text = "Xbox 虚拟手柄"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        gamepadButton = drawerPillToggleButton("虚拟手柄", active = false) { toggleVirtualGamepad() }
        gamepadRow.addView(gamepadButton)
        perCard.addView(gamepadRow)

        perCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        val rightDragRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        rightDragRow.addView(TextView(this).apply {
            text = "持续右键拖拽模式"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        drawerRightDragToggleBtn = drawerPillToggleButton("已关闭", active = false) {
            val active = attempt ?: return@drawerPillToggleButton
            val next = !touchEngine.continuousRightClick
            dispatchPointerActions(active, touchEngine.setContinuousRightClick(next))
            refreshDrawerDynamicState()
            showBanner(if (next) "已开启持续右键模式 · 按住滑动可持续旋转视角" else "已关闭持续右键模式")
        }
        rightDragRow.addView(drawerRightDragToggleBtn)
        perCard.addView(rightDragRow)

        perCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        perCard.addView(drawerNavRow("触控与外接鼠标灵敏度") { sensitivityDialog() })
        perCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        val mouseLockRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        mouseLockRow.addView(TextView(this).apply {
            text = "外接鼠标指针锁定"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        drawerMouseLockBtn = drawerPillToggleButton("锁定", active = false) {
            val active = attempt ?: return@drawerPillToggleButton
            if (mouseLockSession == null) requestMouseLock(active) else release()
            refreshDrawerDynamicState()
        }
        mouseLockRow.addView(drawerMouseLockBtn)
        perCard.addView(mouseLockRow)

        perCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        perCard.addView(drawerNavRow("实体键盘映射") { activePeerId?.let { physicalKeyboardDialog(activeOrigin, it) } })
        perCard.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply { leftMargin = dp(14); rightMargin = dp(14) })
        val fullKbRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(12), dp(10))
        }
        fullKbRow.addView(TextView(this).apply {
            text = "桌面完整键盘"
            textSize = 14f
            setTextColor(Color.rgb(240, 244, 250))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        fullKeyboardButton = drawerPillToggleButton("全功能 PC 键盘", active = false) { toggleFullKeyboard() }
        fullKbRow.addView(fullKeyboardButton)
        perCard.addView(fullKbRow)
        peripheralsPage.addView(perCard)

        drawerPages = mapOf(
            DrawerPage.MAIN to mainPage,
            DrawerPage.DISPLAY to displayPage,
            DrawerPage.SECURITY to securityPage,
            DrawerPage.PERIPHERALS to peripheralsPage,
        )
        val pagesHolder = column().apply {
            addView(mainPage)
            addView(displayPage)
            addView(securityPage)
            addView(peripheralsPage)
        }
        drawerScroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            addView(pagesHolder)
        }
        drawerContainer.addView(drawerScroll, LinearLayout.LayoutParams(-1, 0, 1f))
        toolbarPanel.addView(drawerContainer, LinearLayout.LayoutParams(0, -1, 1f))

        // Far-Right Vertical Black Quick Dock (matching Screenshots 3, 4, 6)
        val quickDock = column().apply {
            setBackgroundColor(Color.argb(248, 13, 16, 22))
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(4), dp(14), dp(4), dp(14))
            isClickable = true
        }
        drawerQuickDockMainBtn = drawerQuickDockButton("操作") { switchDrawerPage(DrawerPage.MAIN) }
        val keyboardButton = drawerQuickDockButton("键盘") { toggleQuickTypeBar() }
        val qualityButton = drawerQuickDockButton("画质") { qualityDialog() }
        displayButton = drawerQuickDockButton("切屏") { displaySwitchDialog() }.apply { visibility = View.GONE }
        val showDesktopButton = drawerQuickDockButton("显示\n桌面") {
            if (attempt?.sendKeyCombo(listOf("MetaLeft", "KeyD")) == true) {
                if (toolbarExpanded) toggleToolbar()
                showBanner("已发送显示桌面")
            }
        }
        val allWindowsButton = drawerQuickDockButton("所有\n窗口") {
            if (attempt?.sendKeyCombo(listOf("MetaLeft", "Tab")) == true) {
                if (toolbarExpanded) toggleToolbar()
                showBanner("已发送多任务视图")
            }
        }
        val collapseDrawerBtn = drawerQuickDockButton("收起") {
            if (toolbarExpanded) toggleToolbar()
        }.apply {
            setTextColor(Color.rgb(142, 154, 176))
        }

        quickDock.addView(drawerQuickDockMainBtn, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
        quickDock.addView(keyboardButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
        quickDock.addView(qualityButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
        quickDock.addView(displayButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
        quickDock.addView(showDesktopButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
        quickDock.addView(allWindowsButton, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
        quickDock.addView(View(this), LinearLayout.LayoutParams(dp(1), 0, 1f))
        quickDock.addView(collapseDrawerBtn, LinearLayout.LayoutParams(-1, -2))

        toolbarPanel.addView(quickDock, LinearLayout.LayoutParams(dp(66), -1))
        controlTools = listOf(
            drawerControlSection,
            drawerSecurityNavRow,
            drawerPeripheralsNavRow,
            drawerQuickActionsCard,
            drawerDisplayScreenModeRow,
            drawerDisplayVirtualRow,
            keyboardButton,
            showDesktopButton,
            allWindowsButton,
        )

        viewer.addView(toolbarPanel, FrameLayout.LayoutParams(dp(366), -1, Gravity.END))
        syncTouchModeUi()
        syncDrawerTileStyles()
    }

    private fun updateToolbarPanelWidth() {
        if (!::toolbarPanel.isInitialized || !::viewer.isInitialized || viewer.width <= 0) return
        val lp = toolbarPanel.layoutParams as? FrameLayout.LayoutParams ?: return
        val targetW = minOf(dp(374), (viewer.width * 0.92f).toInt().coerceAtLeast(dp(300)))
        if (lp.width != targetW) {
            lp.width = targetW
            toolbarPanel.layoutParams = lp
        }
    }

    private fun switchDrawerPage(page: DrawerPage) {
        activeDrawerPage = page
        if (!::drawerPages.isInitialized) return
        for ((key, view) in drawerPages) {
            view.visibility = if (key == page) View.VISIBLE else View.GONE
        }
        if (::drawerScroll.isInitialized) drawerScroll.scrollTo(0, 0)
        if (::drawerQuickDockMainBtn.isInitialized) {
            val isMain = page == DrawerPage.MAIN
            drawerQuickDockMainBtn.setTextColor(if (isMain) Color.rgb(92, 152, 255) else Color.rgb(214, 222, 236))
            drawerQuickDockMainBtn.background = pillDrawable(
                fill = if (isMain) Color.argb(45, 43, 108, 246) else Color.TRANSPARENT,
                radius = dp(10).toFloat(),
                stroke = Color.TRANSPARENT,
            )
        }
        refreshDrawerDynamicState()
    }

    private fun refreshDrawerDynamicState() {
        if (!::toolbarPanel.isInitialized) return
        syncTouchModeUi()
        syncDrawerTileStyles()
        refreshDrawerDisplayPage()
        if (::drawerTouchpadToggleBtn.isInitialized) {
            val on = virtualTouchpadVisible()
            drawerTouchpadToggleBtn.text = if (on) "已开启" else "开启"
            stylePillToggle(drawerTouchpadToggleBtn, on)
        }
        if (::drawerRightDragToggleBtn.isInitialized) {
            val on = touchEngine.continuousRightClick
            drawerRightDragToggleBtn.text = if (on) "已开启" else "已关闭"
            stylePillToggle(drawerRightDragToggleBtn, on)
        }
        if (::drawerHostMuteBtn.isInitialized) {
            val active = attempt
            val avail = active?.isHostOutputMuteAvailable() == true
            val muted = active?.isHostOutputMuted() == true
            drawerHostMuteBtn.isEnabled = avail
            drawerHostMuteBtn.text = if (!avail) "不支持" else if (muted) "已静音" else "未静音"
            stylePillToggle(drawerHostMuteBtn, avail && muted)
        }
        if (::drawerMouseLockBtn.isInitialized) {
            val locked = mouseLockSession != null
            drawerMouseLockBtn.text = if (locked) "解除锁定" else "锁定"
            stylePillToggle(drawerMouseLockBtn, locked)
        }
        if (::drawerDisplayCursorValue.isInitialized) {
            drawerDisplayCursorValue.text = remoteCursor.sizeMode.label
        }
    }

    private fun refreshDrawerDisplayPage() {
        if (!::drawerDisplayQualityRow.isInitialized || !::drawerDisplayMonitorList.isInitialized) return
        val active = attempt
        val presetSummary = when {
            requestedQuality.useCustomBitrate -> "${requestedQuality.customBitrateKbps / 1000}M"
            requestedQuality.preset != null -> requestedQuality.preset!!.label
            else -> "自动"
        }
        if (::drawerDisplaySubtitle.isInitialized) {
            val screenTag = if (remoteDisplays.size >= 2) " · ${remoteDisplays.size}屏" else ""
            drawerDisplaySubtitle.text = "$presetSummary$screenTag"
        }

        // Rebuild inline quality preset chips (自动 | 省流 | 高清 | 超清 | 原画 | 自定义)
        drawerDisplayQualityRow.removeAllViews()
        val presets: List<Pair<String, VideoQualityPreset?>> =
            listOf("自动" to null) + VideoQualityPreset.entries.map { it.label to it }
        val supportsPresets = active?.supportsQualityPresets() == true
        for ((title, preset) in presets) {
            val selected = !requestedQuality.useCustomBitrate && requestedQuality.preset == preset
            val chip = Button(this).apply {
                text = title
                textSize = 12.5f
                isAllCaps = false
                setTextColor(if (selected) Color.WHITE else Color.rgb(212, 222, 238))
                background = pillDrawable(
                    fill = if (selected) brandBlue else Color.rgb(42, 48, 60),
                    radius = dp(10).toFloat(),
                    stroke = if (selected) Color.rgb(118, 170, 255) else Color.argb(65, 130, 150, 185),
                )
                minHeight = dp(42)
                minimumHeight = dp(42)
                minWidth = dp(56)
                minimumWidth = dp(56)
                setPadding(dp(12), dp(8), dp(12), dp(8))
                isEnabled = preset == null || supportsPresets
                setOnClickListener {
                    requestQuality(requestedQuality.copy(bitrateKbps = 0, useCustomBitrate = false, preset = preset))
                }
            }
            drawerDisplayQualityRow.addView(chip, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(6) })
        }
        val customSelected = requestedQuality.useCustomBitrate
        val customChip = Button(this).apply {
            text = if (customSelected) "${requestedQuality.customBitrateKbps / 1000}M" else "自定义"
            textSize = 12.5f
            isAllCaps = false
            setTextColor(if (customSelected) Color.WHITE else Color.rgb(212, 222, 238))
            background = pillDrawable(
                fill = if (customSelected) brandBlue else Color.rgb(42, 48, 60),
                radius = dp(10).toFloat(),
                stroke = if (customSelected) Color.rgb(118, 170, 255) else Color.argb(65, 130, 150, 185),
            )
            minHeight = dp(42)
            minimumHeight = dp(42)
            minWidth = dp(60)
            minimumWidth = dp(60)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            setOnClickListener { qualityDialog() }
        }
        drawerDisplayQualityRow.addView(customChip)

        // Rebuild multi-monitor radio rows (matching Screenshot 6)
        drawerDisplayMonitorList.removeAllViews()
        val savedId = activePeerId?.let { identity.savedPreferredDisplay(activeOrigin, it) }
        if (remoteDisplays.isEmpty()) {
            drawerDisplayMonitorList.addView(TextView(this).apply {
                text = "等待显示器信息…"
                textSize = 13f
                setTextColor(Color.rgb(150, 162, 182))
                setPadding(dp(6), dp(8), dp(6), dp(8))
            })
        } else {
            remoteDisplays.forEachIndexed { idx, d ->
                if (idx > 0) {
                    drawerDisplayMonitorList.addView(drawerDivider(), LinearLayout.LayoutParams(-1, dp(1)).apply {
                        leftMargin = dp(4); rightMargin = dp(4)
                    })
                }
                val isCurrent = d.id == currentDisplayId
                val dim = if (d.width > 0 && d.height > 0) " (${d.width}×${d.height})" else ""
                val fav = if (d.id == savedId) " · 常用" else ""
                val rowBtn = row().apply {
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(6), dp(10), dp(6), dp(10))
                    isClickable = true
                    isFocusable = true
                    setOnClickListener { switchToDisplay(d) }
                }
                rowBtn.addView(TextView(this).apply {
                    text = if (isCurrent) "◉" else "○"
                    textSize = 15f
                    setTextColor(if (isCurrent) Color.rgb(74, 138, 255) else Color.rgb(138, 150, 170))
                }, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(10) })
                rowBtn.addView(TextView(this).apply {
                    text = "${d.label}$dim$fav"
                    textSize = 13.5f
                    setTextColor(if (isCurrent) Color.WHITE else Color.rgb(206, 216, 232))
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                }, LinearLayout.LayoutParams(0, -2, 1f))
                drawerDisplayMonitorList.addView(rowBtn)
            }
        }
    }

    private fun syncTouchModeUi() {
        if (!::touchDirectButton.isInitialized) return
        val segments = listOf(
            touchDirectButton to TouchMode.DIRECT,
            touchPointerButton to TouchMode.TOUCHPAD,
            touchNativeButton to TouchMode.NATIVE_TOUCH,
        )
        for ((btn, mode) in segments) {
            val selected = touchEngine.mode == mode
            btn.background = pillDrawable(
                fill = if (selected) brandBlue else Color.TRANSPARENT,
                radius = dp(9).toFloat(),
                stroke = Color.TRANSPARENT,
            )
            btn.setTextColor(if (selected) Color.WHITE else Color.rgb(174, 186, 206))
            btn.setTypeface(null, if (selected) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
        }
    }

    private fun syncDrawerTileStyles() {
        if (::audioButton.isInitialized) {
            val active = attempt
            val audioOn = active != null && !active.lowLatency && !active.audioMuted
            audioButton.background = pillDrawable(
                fill = if (audioOn) brandBlue else Color.rgb(43, 48, 59),
                radius = dp(13).toFloat(),
                stroke = if (audioOn) Color.rgb(106, 158, 255) else Color.argb(65, 140, 160, 195),
            )
        }
        if (::viewOnlyButton.isInitialized) {
            val viewing = attempt?.isViewingOnly() == true
            viewOnlyButton.background = pillDrawable(
                fill = if (viewing) brandBlue else Color.rgb(43, 48, 59),
                radius = dp(13).toFloat(),
                stroke = if (viewing) Color.rgb(106, 158, 255) else Color.argb(65, 140, 160, 195),
            )
        }
        if (::gameButton.isInitialized) stylePillToggle(gameButton, gameOverlayVisible)
        if (::privacyButton.isInitialized) stylePillToggle(privacyButton, privacyEnabled)
        if (::gamepadButton.isInitialized) stylePillToggle(gamepadButton, virtualGamepadVisible)
        if (::fitButton.isInitialized) stylePillToggle(fitButton, touchEngine.fitMode == DisplayFitMode.FILL)
        if (::floatingMouseToggleButton.isInitialized) {
            floatingMouseToggleButton.text = if (floatingMouseButtonsEnabled) "已开启" else "已关闭"
            stylePillToggle(floatingMouseToggleButton, floatingMouseButtonsEnabled)
        }
    }

    private fun selectTouchMode(mode: TouchMode) {
        if (touchEngine.mode != mode) {
            changeTouchMode(mode)
        }
        syncTouchModeUi()
        showBanner(
            when (touchEngine.mode) {
                TouchMode.TOUCHPAD -> "单指移动鼠标，长按后拖拽。双指轻点右键，捏合缩放，同向滑动滚动远端页面"
                TouchMode.DIRECT -> "屏幕触控：指哪点哪，长按右键。双指捏合缩放，同向滑动滚动远端页面"
                TouchMode.NATIVE_TOUCH -> "Windows 原生多点触控：支持多指触控、双指缩放与滚动"
            }
        )
    }

    private fun pillDrawable(fill: Int, radius: Float, stroke: Int) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = radius
        setStroke(1, stroke)
    }

    private fun toolbarButton(title: String, fill: Int = Color.argb(215, 36, 49, 71), action: () -> Unit) = Button(this).apply {
        text = title
        textSize = 12f
        isAllCaps = false
        setTextColor(Color.WHITE)
        background = pillDrawable(fill, dp(8).toFloat(), Color.argb(90, 160, 185, 220))
        minHeight = 0
        minimumHeight = 0
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(10), dp(7), dp(10), dp(7))
        layoutParams = LinearLayout.LayoutParams(-2, -2).apply {
            marginStart = dp(3)
            marginEnd = dp(3)
        }
        setOnClickListener { action() }
    }

    private fun toggleToolbar() {
        toolbarExpanded = !toolbarExpanded
        if (toolbarExpanded && ::quickTypeBar.isInitialized && quickTypeBar.visibility == View.VISIBLE) {
            hideQuickTypeBar()
        }
        if (toolbarExpanded) {
            updateToolbarPanelWidth()
            switchDrawerPage(DrawerPage.MAIN)
            registerGameBack()
        } else {
            clearGameBackIfIdle()
        }
        toolbarPanel.visibility = if (toolbarExpanded) View.VISIBLE else View.GONE
    }

    private fun touchModeLabel(mode: TouchMode): String = when (mode) {
        TouchMode.TOUCHPAD -> "鼠标指针"
        TouchMode.DIRECT -> "屏幕触控"
        TouchMode.NATIVE_TOUCH -> "多点触控"
    }

    private fun toggleTouchMode() {
        val next = when (touchEngine.mode) {
            TouchMode.TOUCHPAD -> TouchMode.DIRECT
            TouchMode.DIRECT -> TouchMode.NATIVE_TOUCH
            TouchMode.NATIVE_TOUCH -> TouchMode.TOUCHPAD
        }
        selectTouchMode(next)
    }

    private fun changeTouchMode(mode: TouchMode) {
        if (mode == touchEngine.mode) return
        if (virtualTouchpadVisible()) virtualTouchpad.reset()
        main.removeCallbacks(longPressCheck)
        val actions = touchEngine.changeMode(mode)
        attempt?.let { dispatchPointerActions(it, actions) }
        endCursorPrediction()
        if (mode == TouchMode.TOUCHPAD) {
            pendingTouchpadCenter = TouchpadCenter.LOCAL
            refreshCursor()
        }
    }

    private fun toggleFitMode() {
        touchEngine.fitMode = if (touchEngine.fitMode == DisplayFitMode.FIT) DisplayFitMode.FILL else DisplayFitMode.FIT
        touchEngine.resetZoom()
        fitButton.text = if (touchEngine.fitMode == DisplayFitMode.FIT) "适应" else "铺满"
        syncDrawerTileStyles()
        updateRendererLayout()
        showBanner(if (touchEngine.fitMode == DisplayFitMode.FIT) "自适应全屏（完整显示全部桌面区域）" else "铺满屏幕")
    }

    private fun toggleAudioMute() {
        val active = attempt ?: return
        if (active.lowLatency) return
        active.audioMuted = !active.audioMuted
        audioButton.text = if (active.audioMuted) "已静音" else "声音"
        syncDrawerTileStyles()
        showBanner(if (active.audioMuted) "已静音远端声音" else "已开启远端声音")
    }

    private fun togglePrivacy() {
        val active = attempt ?: return
        if (!active.canInput()) {
            showBanner("防窥屏需要操控权限")
            return
        }
        if (privacyPendingMessage != null) return
        val next = !privacyEnabled
        if (active.setPrivacy(next)) {
            val message = if (next) "正在开启电脑防窥屏" else "正在关闭电脑防窥屏"
            privacyPendingMessage = message
            showBanner(message)
            main.postDelayed(privacyTimeout, 35_000)
        } else showBanner("防窥切换未发送，请检查连接")
    }

    private fun powerDialog() {
        val active = attempt ?: return
        if (!active.canInput()) {
            showBanner("远程电源控制需要操控权限")
            return
        }
        val items = arrayOf("锁定电脑屏幕", "发送 Ctrl+Alt+Del (安全注意序列)", "重启远端电脑（5 秒后）", "关闭远端电脑（5 秒后）")
        val actions = arrayOf("lock", "cad", "restart", "shutdown")
        AlertDialog.Builder(this).setTitle("远端电源管理")
            .setItems(items) { _, which ->
                AlertDialog.Builder(this).setTitle("确认操作")
                    .setMessage("确定要执行「${items[which]}」吗？")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("确认") { _, _ ->
                        if (active.sendPowerAction(actions[which])) showBanner("已发送：${items[which]}")
                    }.show()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun toggleVirtualGamepad() {
        if (virtualGamepadVisible) {
            closeVirtualGamepad()
            return
        }
        if (attempt?.canInput() != true) {
            showBanner("当前会话未开放操控权限")
            return
        }
        closeGameControls()
        closeVirtualTouchpad()
        hideQuickTypeBar()
        hideFullKeyboard()
        virtualGamepadVisible = true
        virtualGamepad.visibility = View.VISIBLE
        gamepadButton.text = "关手柄"
        syncDrawerTileStyles()
        updateFloatingMouseBarVisibility()
        if (toolbarExpanded) toggleToolbar()
        registerGameBack()
        showBanner("Xbox 360 虚拟手柄已开启（需电脑端开启虚拟手柄授权并安装 ViGEmBus）")
    }

    private fun closeVirtualGamepad() {
        if (!virtualGamepadVisible && (!::virtualGamepad.isInitialized || virtualGamepad.visibility != View.VISIBLE)) return
        virtualGamepadVisible = false
        if (::virtualGamepad.isInitialized) {
            virtualGamepad.releaseAll()
            virtualGamepad.visibility = View.GONE
        }
        attempt?.releaseGamepad()
        if (::gamepadButton.isInitialized) gamepadButton.text = "虚拟手柄"
        syncDrawerTileStyles()
        updateFloatingMouseBarVisibility()
        clearGameBackIfIdle()
    }

    private fun virtualTouchpadVisible(): Boolean = ::virtualTouchpad.isInitialized && virtualTouchpad.visibility == View.VISIBLE

    private fun openVirtualTouchpad(active: RemoteSession) {
        if (active !== attempt || !active.canInput() || !viewer.isShown) return
        closeGameControls()
        closeVirtualGamepad()
        hideQuickTypeBar()
        hideFullKeyboard()
        release()
        if (toolbarExpanded) toggleToolbar()
        virtualTouchpadPosition = null
        virtualTouchpad.followFinger = preferences.getBoolean("touchpad_scroll_follow_finger", false)
        virtualTouchpad.fitInside(viewer.width, viewer.height)
        virtualTouchpad.visibility = View.VISIBLE
        updateFloatingMouseBarVisibility()
        if (!preferences.getBoolean("touchpad_guide_shown", false)) {
            virtualTouchpad.showFirstRunGuide {
                preferences.edit().putBoolean("touchpad_guide_shown", true).apply()
            }
        }
        registerGameBack()
    }

    private fun closeVirtualTouchpad() {
        if (!virtualTouchpadVisible()) return
        virtualTouchpad.reset()
        virtualTouchpad.visibility = View.GONE
        virtualTouchpadPosition = null
        if (touchEngine.mode != TouchMode.TOUCHPAD) endCursorPrediction()
        updateFloatingMouseBarVisibility()
        clearGameBackIfIdle()
    }

    private fun virtualTouchpadTarget(): TouchpadVector {
        val cursor = if (canPredictCursor()) cursorPredictor.displayPosition(true, SystemClock.uptimeMillis()) else null
        return cursor?.let { TouchpadVector(it.x, it.y) } ?: virtualTouchpadPosition ?: TouchpadVector(.5f, .5f)
    }

    private fun moveVirtualTouchpad(dx: Float, dy: Float): Boolean {
        val active = attempt?.takeIf { it.canInput() && virtualTouchpadVisible() } ?: return false
        val viewport = currentViewport() ?: return false
        val current = virtualTouchpadTarget()
        val panX = touchEngine.panX
        val panY = touchEngine.panY
        val move = touchEngine.moveLocalPointer(current.x, current.y, dx, dy, viewport,
            viewer.width, viewer.height, carryCursorWithFrame = false, insets = pointerMoveInsets())
        val (x, y) = move
        if (panX != touchEngine.panX || panY != touchEngine.panY) applyViewportTransform()
        if (x == current.x && y == current.y) return true
        val local = canPredictCursor() && cursorPredictor.setTouchpadPosition(x, y)
        if (local) refreshCursor()
        if (active.sendTouchPointerPosition(x, y)) {
            virtualTouchpadPosition = TouchpadVector(x, y)
            return true
        }
        if (local) {
            cursorPredictor.clearPrediction()
            refreshCursor()
        }
        return false
    }

    private fun sendVirtualTouchpadButton(index: Int, down: Boolean): Boolean {
        val active = attempt?.takeIf { it.canInput() } ?: return false
        if (down) {
            val target = virtualTouchpadTarget()
            if (!active.sendTouchPointerPosition(target.x, target.y)) return false
        }
        return active.sendInput(JSONObject().put("type", "relbutton").put("button", index).put("down", down))
    }

    private fun toggleGameOverlay() {
        if (gameOverlayVisible) {
            closeGameControls()
            return
        }
        if (attempt?.canInput() != true) {
            showBanner("当前会话未开放操控权限")
            return
        }
        closeVirtualGamepad()
        showGameControls()
        if (toolbarExpanded) toggleToolbar()
        showBanner("游戏键位已开启，空白处可滑动转视角")
    }

    private fun showGameControls() {
        closeVirtualTouchpad()
        val peer = activePeerId ?: return
        val defaults = GameLayout.defaults(sessionLandscape)
        gameOverlay.showLayout(identity.savedGameLayout(activeOrigin, peer, sessionLandscape), defaults, edit = false)
        gameOverlay.visibility = View.VISIBLE
        gameOverlayVisible = true
        gameButton.text = "关游戏键"
        floatingBall.visibility = View.VISIBLE
        miniHud.visibility = if (miniHudVisible) View.VISIBLE else View.GONE
        changeTouchMode(TouchMode.TOUCHPAD)
        syncTouchModeUi()
        syncDrawerTileStyles()
        updateFloatingMouseBarVisibility()
        registerGameBack()
    }

    private fun closeGameControls() {
        if (!gameOverlayVisible && !gameOverlay.isEditing) return
        gameOverlayVisible = false
        gameOverlay.clear()
        gameButton.text = "游戏键"
        floatingBall.visibility = View.VISIBLE
        miniHud.visibility = if (miniHudVisible) View.VISIBLE else View.GONE
        syncDrawerTileStyles()
        updateFloatingMouseBarVisibility()
        clearGameBackIfIdle()
    }

    private fun editGameLayout() {
        val peer = activePeerId ?: return
        if (!gameOverlayVisible && attempt?.canInput() != true) {
            showBanner("当前会话未开放操控权限")
            return
        }
        release()
        closeVirtualTouchpad()
        if (activePeerId != peer) return
        hideQuickTypeBar()
        hideFullKeyboard()
        if (toolbarExpanded) toggleToolbar()
        floatingBall.visibility = View.GONE
        miniHud.visibility = View.GONE
        gameOverlay.showLayout(
            identity.savedGameLayout(activeOrigin, peer, sessionLandscape),
            GameLayout.defaults(sessionLandscape),
            edit = true,
        )
        gameOverlay.visibility = View.VISIBLE
        updateFloatingMouseBarVisibility()
        registerGameBack()
    }

    private fun saveGameLayout(controls: List<GameControl>) {
        val peer = activePeerId ?: return
        val saved = runCatching { identity.saveGameLayout(activeOrigin, peer, sessionLandscape, controls) }
        if (saved.isFailure) {
            showNotice("保存布局失败，请重试")
            return
        }
        showGameControls()
        showBanner("游戏键位已保存")
    }

    private fun cancelGameEdit() {
        if (gameOverlayVisible) showGameControls() else closeGameControls()
    }

    private fun registerGameBack() {
        if (Build.VERSION.SDK_INT >= 33 && gameBackCallback == null) {
            gameBackCallback = OnBackInvokedCallback { handleGameBack() }.also {
                onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it)
            }
        }
    }

    private fun clearGameBackIfIdle() {
        if (Build.VERSION.SDK_INT < 33 || gameOverlayVisible || gameOverlay.isEditing || virtualGamepadVisible ||
            fullKeyboardVisible || keyboardPanelVisible() || virtualTouchpadVisible() || toolbarExpanded) return
        gameBackCallback?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
        gameBackCallback = null
    }

    private fun handleGameBack(): Boolean {
        if (gameOverlay.isEditing) {
            cancelGameEdit()
            return true
        }
        if (toolbarExpanded) {
            if (activeDrawerPage != DrawerPage.MAIN) {
                switchDrawerPage(DrawerPage.MAIN)
            } else {
                toggleToolbar()
            }
            return true
        }
        if (virtualGamepadVisible) {
            closeVirtualGamepad()
            return true
        }
        if (virtualTouchpadVisible()) {
            closeVirtualTouchpad()
            return true
        }
        if (keyboardPanelVisible() || fullKeyboardVisible) {
            hideQuickTypeBar()
            return true
        }
        if (!gameOverlayVisible) return false
        closeGameControls()
        return true
    }

    private fun sendGameInput(binding: GameBinding, down: Boolean): Boolean {
        if (down && gameOverlay.isEditing) return false
        val active = attempt?.takeIf { it.canInput() } ?: return false
        if (binding is GameBinding.Macro) {
            if (!down) return true
            val steps = binding.steps
            val isChord = steps.all { !it.isMouse } && steps.size in 2..4 &&
                steps.first().code in setOf("ControlLeft", "AltLeft", "ShiftLeft", "MetaLeft")
            if (isChord) return active.sendKeyCombo(steps.map { it.code })
            var delay = 0L
            for (step in steps) {
                val hold = step.delayMs.coerceIn(15, 300).toLong()
                main.postDelayed({
                    if (attempt === active && active.canInput()) {
                        val msg = if (step.isMouse) JSONObject().put("type", "relbutton").put("button", step.mouseButton)
                        else JSONObject().put("type", "key").put("code", step.code)
                        active.sendInput(msg.put("down", true))
                    }
                }, delay)
                main.postDelayed({
                    if (attempt === active && active.canInput()) {
                        val msg = if (step.isMouse) JSONObject().put("type", "relbutton").put("button", step.mouseButton)
                        else JSONObject().put("type", "key").put("code", step.code)
                        active.sendInput(msg.put("down", false))
                    }
                }, delay + hold)
                delay += hold + 25L
            }
            return true
        }
        val message = when (binding) {
            is GameBinding.Key -> JSONObject().put("type", "key").put("code", binding.code)
            is GameBinding.Mouse -> JSONObject().put("type", "relbutton").put("button", binding.button)
            GameBinding.Wasd -> return false
            is GameBinding.Macro -> return true
        }
        return active.sendInput(message.put("down", down))
    }

    private fun showNotice(message: String) {
        android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_SHORT).show()
    }

    private fun switchToDisplay(target: RemoteDisplay) {
        val active = attempt ?: return
        val savedId = activePeerId?.let { identity.savedPreferredDisplay(activeOrigin, it) }
        when {
            target !in remoteDisplays -> showBanner("显示器列表已更新，请重新选择")
            target.id == currentDisplayId -> {
                val peer = activePeerId
                if (peer != null && !sessionUsesWirelessDisplay && savedId != target.id) {
                    identity.savePreferredDisplay(activeOrigin, peer, target.id)
                    refreshDrawerDisplayPage()
                    showBanner("已将 ${target.label} 设为常用显示器")
                }
            }
            active.switchDisplay(target.id) -> {
                pendingSavedDisplayId = target.id
                clearPointerState()
                gameOverlay.releaseHeldInputs()
                displayButton.isEnabled = false
                displayButton.text = "切屏中…"
            }
            else -> showBanner("暂时无法切屏，请稍后再试")
        }
    }

    private fun displaySwitchDialog() {
        val active = attempt ?: return
        val choices = remoteDisplays
        if (choices.size < 2) {
            showBanner("远端仅检测到 1 个显示器")
            return
        }
        val savedId = activePeerId?.let { identity.savedPreferredDisplay(activeOrigin, it) }
        val labels = choices.map { d ->
            val mark = if (d.id == currentDisplayId) " ✓" else ""
            val dim = if (d.width > 0 && d.height > 0) " · ${d.width}×${d.height}" else ""
            val fav = if (d.id == savedId) " · 常用" else ""
            "${d.label}$dim$fav$mark"
        }.toTypedArray()
        AlertDialog.Builder(this).setTitle("切换远端显示器")
            .setItems(labels) { _, idx ->
                if (active !== attempt) return@setItems
                switchToDisplay(choices[idx])
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun sendRightClick() {
        val active = attempt ?: return
        if (!active.canInput()) {
            showBanner("当前为仅观看模式")
            return
        }
        dispatchPointerActions(active, touchEngine.rightClickAtCursor())
    }

    private fun toggleOrientation() {
        release()
        sessionLandscape = !sessionLandscape
        applySessionDisplayMode()
        if (gameOverlayVisible) showGameControls()
        orientButton.text = if (sessionLandscape) "竖屏" else "横屏"
    }

    private fun toggleViewOnly() {
        val active = attempt ?: return
        if (!active.hasInputPermission()) {
            showBanner("电脑未授权本次操控")
            return
        }
        if (!active.viewOnlyOverride) {
            closeGameControls()
            closeVirtualGamepad()
            hideFullKeyboard()
            clearPointerState()
        }
        active.viewOnlyOverride = !active.viewOnlyOverride
    }

    private fun updateViewingMode(active: RemoteSession) {
        if (!inSession || active.fileOnly) return
        val viewing = active.isViewingOnly()
        showViewingTools(viewing, active.hasInputPermission())
        moreToolsPicker?.dismiss()
        if (viewing) {
            clearPointerState()
            closeVirtualTouchpad()
            closeVirtualGamepad()
            hideQuickTypeBar()
            hideFullKeyboard()
            remoteClipboard = null
            confirmClipboardImage(null)
            remoteAppPicker?.dismiss()
            screenModePicker?.dismiss()
            incomingFileDialog?.dismiss()
            incomingFolderDialog?.dismiss()
        } else setAnnotating(false)
    }

    private fun showViewingTools(viewing: Boolean, canControl: Boolean) {
        controlTools.forEach { it.visibility = if (viewing) View.GONE else View.VISIBLE }
        if (viewing && (activeDrawerPage == DrawerPage.SECURITY || activeDrawerPage == DrawerPage.PERIPHERALS)) {
            switchDrawerPage(DrawerPage.MAIN)
        }
        viewOnlyButton.text = when {
            !viewing -> "仅观看"
            canControl -> "恢复操控"
            else -> "仅观看中"
        }
        viewOnlyButton.isEnabled = !viewing || canControl
        if (::drawerAnnotationRow.isInitialized) drawerAnnotationRow.visibility = if (viewing) View.VISIBLE else View.GONE
        annotationButton.visibility = if (viewing) View.VISIBLE else View.GONE
        clearAnnotationButton.visibility = if (viewing && annotating) View.VISIBLE else View.GONE
        syncDrawerTileStyles()
        updateFloatingMouseBarVisibility()
    }

    private fun setAnnotating(active: Boolean) {
        if (active && attempt?.isViewingOnly() != true) return
        if (annotating == active) return
        annotating = active
        viewerAnnotation.visibility = if (active) View.VISIBLE else View.GONE
        annotationButton.text = if (active) "退出批注" else "批注"
        clearAnnotationButton.visibility = if (active) View.VISIBLE else View.GONE
        if (active) {
            attempt?.startViewingInk()
            showBanner("单指绘制批注，双指缩放或移动画面")
        } else {
            attempt?.stopViewingInk()
            viewerAnnotation.clear(publish = false)
        }
    }

    private fun applySessionDisplayMode() {
        if (!inSession || miniWindow.entry != null) return
        requestedOrientation = if (sessionLandscape) {
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        enterImmersiveMode()
    }

    @Suppress("DEPRECATION")
    private fun enterImmersiveMode() {
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        applyLightSystemBars(false)
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.let { controller ->
                controller.hide(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_FULLSCREEN
                )
        }
    }

    @Suppress("DEPRECATION")
    private fun exitImmersiveMode() {
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        window.statusBarColor = screenBackground
        window.navigationBarColor = screenBackground
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(true)
            window.insetsController?.show(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
        } else {
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
        }
        applyLightSystemBars(true)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        androidScreenShare?.configurationChanged()
        if (inSession) {
            release()
            if (miniWindow.entry == null) enterImmersiveMode()
            main.post {
                updateRendererLayout()
                updateKeyboardScreenShift()
                updateToolbarPanelWidth()
                snapBallInsideBounds()
            }
        }
    }

    private fun connect() {
        val origin = readOrigin() ?: return
        discardDesktopOffer()
        main.removeCallbacks(autoReconnect)
        signalingRetryPending = false
        reconnectDelayMs = 2_000L
        cancelDeviceShortcut()
        shortcutPreflightError = null
        if (androidScreenShare?.busy() == true) androidScreenShare?.stop("服务器已切换，屏幕共享已结束")
        attempt?.close()
        if (activeOrigin != origin) {
            directFailureReport = null
            directFailureButton.visibility = View.GONE
            cancelReconnect()
            cancelDeviceShortcut()
            shortcutPreflightError = null
            lastDevicesEvent = null
            groupFilter = null
        }
        activeOrigin = origin
        preferences.edit().putString("origin", origin).apply()
        hideKeyboard()
        status(if (reconnectRequest != null) "正在重新连接电脑…" else "正在刷新设备状态…")
        lastDevicesEvent = null
        signaling.connect(origin)
        showCachedDevices()
    }

    private fun checkAppUpdate() {
        if (updateBusy) return
        val current = packageManager.getPackageInfo(packageName, 0).versionName.orEmpty()
        updateBusy = true
        val checking = AlertDialog.Builder(this).setTitle("检查更新")
            .setMessage("正在检查 GitHub 发行版本…").setCancelable(false).show()
        updateExecutor.execute {
            val result = runCatching { appUpdate.check(current) }
            main.post {
                if (destroying || isFinishing) return@post
                checking.dismiss()
                updateBusy = false
                val update = result.getOrNull()
                val message = when {
                    result.isFailure -> "无法检查更新，请确认可以访问 GitHub 后重试。"
                    update == null -> "当前版本 $current 已是最新版本。"
                    else -> "当前版本 $current，可更新到 ${update.version}。"
                }
                AlertDialog.Builder(this).setTitle("检查更新").setMessage(message)
                    .setNegativeButton("关闭", null).apply {
                        if (update != null) setPositiveButton("下载并更新") { _, _ -> downloadAppUpdate(update) }
                    }.show()
            }
        }
    }

    private fun downloadAppUpdate(release: AndroidRelease) {
        if (updateBusy) return
        updateBusy = true
        val progress = AlertDialog.Builder(this).setTitle("正在更新")
            .setMessage("正在下载并校验 Android 安装包…").setCancelable(false).show()
        updateExecutor.execute {
            val directory = UpdateApkProvider.directory(this)
            val apk = File(directory, randomId(16) + ".apk")
            val result = runCatching {
                check(directory.isDirectory || directory.mkdirs())
                val now = System.currentTimeMillis()
                directory.listFiles()?.filter { now - it.lastModified() > 24 * 60 * 60 * 1000L }
                    ?.forEach { it.delete() }
                appUpdate.download(release, apk)
                val info = packageManager.getPackageArchiveInfo(apk.absolutePath, 0)
                val installed = packageManager.getPackageInfo(packageName, 0)
                check(info?.packageName == packageName && info.versionName == release.version &&
                    packageVersionCode(info) > packageVersionCode(installed))
            }
            if (result.isFailure) apk.delete()
            main.post {
                if (destroying || isFinishing) return@post
                progress.dismiss()
                updateBusy = false
                if (result.isFailure) {
                    showNotice("更新包下载或校验失败，请重试")
                    return@post
                }
                verifiedUpdate = apk
                if (packageManager.canRequestPackageInstalls()) launchUpdateInstaller(apk)
                else requestUpdateInstallPermission()
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun packageVersionCode(info: android.content.pm.PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()

    @Suppress("DEPRECATION")
    private fun requestUpdateInstallPermission() {
        AlertDialog.Builder(this).setTitle("允许安装更新")
            .setMessage("在系统设置中允许 Own Remote 安装应用。返回后会打开系统安装器。")
            .setNegativeButton("取消", null)
            .setPositiveButton("打开设置") { _, _ ->
                runCatching {
                    startActivityForResult(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.fromParts("package", packageName, null)), grantUpdateInstall)
                }.onFailure { showNotice("无法打开系统安装权限设置") }
            }.show()
    }

    private fun launchUpdateInstaller(apk: File) {
        val uri = UpdateApkProvider.uri(this, apk)
        runCatching {
            startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, UpdateApkProvider.mimeType)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        }.onFailure { showNotice("无法打开 Android 系统安装器") }
    }

    private fun enrollmentDialog() {
        cancelReconnect()
        cancelDeviceShortcut()
        shortcutPreflightError = null
        val origin = readOrigin() ?: return
        val deviceName = name.text.toString().trim()
        if (deviceName.isEmpty() || deviceName.toByteArray().size > 64 || deviceName.any(Char::isISOControl)) {
            name.error = "填写 1–64 字节的设备名"
            return
        }
        val tokenInput = field("服务器生成的一次性添加码", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        AlertDialog.Builder(this)
            .setTitle("添加本机")
            .setView(tokenInput)
            .setNegativeButton("取消", null)
            .setPositiveButton("添加") { _, _ ->
                val token = tokenInput.text.toString().trim()
                tokenInput.text.clear()
                if (token.isBlank() || token.length > 128) {
                    status("添加码无效")
                    return@setPositiveButton
                }
                enrollCall?.cancel()
                status("正在注册本机")
                enrollCall = signaling.enroll(origin, token) { success ->
                    if (success) {
                        enrollmentComplete = true
                        preferences.edit().putBoolean("registered", true)
                            .putString("origin", origin).putString("name", deviceName).apply()
                        endpoint.setText(origin)
                        serverSetupExpanded = false
                        syncServerSetupVisibility()
                        connect()
                    } else {
                        status("添加失败，请检查服务器地址或申请新的添加码")
                    }
                }
            }
            .show()
    }

    private fun onSignal(event: JSONObject) {
        when (event.optString("type")) {
            "ready" -> {
                reconnectDelayMs = 2_000L
                main.removeCallbacks(autoReconnect)
                status(when {
                    reconnectRequest != null -> "正在等待原电脑上线…"
                    shortcutTarget != null -> "正在确认电脑在线状态…"
                    enrollmentComplete -> "本机已添加"
                    else -> shortcutPreflightError ?: ""
                })
            }
            "devices" -> {
                val entries = event.optJSONArray("devices") ?: return
                val known = identity.localDeviceIds(activeOrigin).toSet()
                onlineDeviceIds = buildSet {
                    for (index in 0 until minOf(entries.length(), 2000)) {
                        val device = entries.optJSONObject(index) ?: continue
                        val peer = device.optString("id")
                        if (device.opt("online") == true && peer in known) add(peer)
                    }
                }
                val local = identity.localDevices(activeOrigin, onlineDeviceIds)
                lastDevicesEvent = local
                resumeAfterSignaling(local)
                connectDeviceShortcut(local)
                showDevices(local)
            }
            "message" -> event.optJSONObject("message")?.let {
                val from = event.optString("from")
                val sid = it.optString("session")
                preparedDesktopOffer?.takeIf { login -> login.id == sid }?.let { login ->
                    login.receive(from, it)
                    return
                }
                if (it.optString("kind") == "wol-result") {
                    val bodyRaw = runCatching { fromBase64(it.optString("body"), 2048).toString(Charsets.UTF_8) }.getOrNull()
                    val payload = bodyRaw?.let { txt -> runCatching { JSONObject(txt) }.getOrNull() }
                    val ok = payload?.optBoolean("ok", false) == true
                    val mac = payload?.optString("mac", "") ?: ""
                    status(if (ok) "代理设备已成功广播远程开机包（$mac）" else "代理设备未能发送唤醒包（请检查其代理授权）")
                    return
                }
                if (androidScreenShare?.receive(from, it) != true) {
                    if (fileAttempt?.id == sid) fileAttempt?.receive(from, it)
                    else attempt?.receive(from, it)
                }
            }
            "session-ended" -> {
                val session = event.optString("session")
                if (preparedDesktopOffer?.id == session) {
                    preparedDesktopOffer?.discard(notify = false)
                    preparedDesktopOffer = null
                    requestDevicePresence()
                    return
                }
                val revoked = event.opt("reason") == "device-revoked"
                if (androidScreenShare?.endedByServer(session, revoked) != true) {
                    val endedSession = listOfNotNull(fileAttempt, attempt).firstOrNull { it.id == session } ?: return
                    if (revoked) {
                        forgetPeer(endedSession.origin, endedSession.peer, false)
                        endPeerSessions(endedSession.origin, endedSession.peer, "信令服务器已撤销远端设备", notify = false)
                    } else if (event.opt("reason") == "windows-desktop-ready" && endedSession === attempt &&
                        endedSession.windowsBoot && foreground && miniWindow.entry == null) {
                        val grant = if (endedSession.viewingConnection) SessionPermissions.viewOnly
                            else identity.quickPermissions(endedSession.origin, endedSession.peer)
                        if (grant != null) {
                            reconnectRequest = ReconnectRequest(endedSession.origin, endedSession.peer, null, grant,
                                endedSession.viewOnlyOverride, false, endedSession.viewingConnection,
                                AudioMode.fromFlags(endedSession.lowLatency, endedSession.separateAudio),
                                SystemClock.elapsedRealtime() + 30_000L)
                            main.removeCallbacks(reconnectTimeout)
                            main.postDelayed(reconnectTimeout, 30_000L)
                        }
                        endedSession.close(notifyPeer = false, reason = "Windows 已登录，正在连接桌面")
                        updatePendingConnectionButton()
                        requestDevicePresence()
                    } else {
                        endedSession.close(notifyPeer = false, reason = if (endedSession.fileOnly)
                            "独立文件会话已结束" else "远端会话已结束")
                    }
                }
            }
            "ice" -> attempt?.takeIf { it.id == event.optString("session") }?.receiveTurnIce(event.optJSONArray("iceServers"))
            "error" -> {
                if (!signaling.ready) {
                    cancelDeviceShortcut()
                    status(shortcutPreflightError ?: "设备认证失败，请先添加本机")
                } else if (event.optString("code") in setOf("turn-unavailable", "turn-capacity", "turn-disabled", "unknown-session")) {
                    attempt?.takeIf { it.id == event.optString("session") }?.receiveTurnIce(null)
                }
            }
        }
    }

    private fun requestDevicePresence() {
        signaling.requestPresence(activeOrigin)
    }

    private fun showLocalDeviceId() {
        AlertDialog.Builder(this).setTitle("本机设备 ID").setMessage(identity.id)
            .setNegativeButton("关闭", null)
            .setPositiveButton("复制设备 ID") { _, _ ->
                val clipboard = getSystemService(android.content.ClipboardManager::class.java)
                clipboard.setPrimaryClip(android.content.ClipData.newPlainText("Own Remote 设备 ID", identity.id))
            }.show()
    }

    private fun editLocalDevice(peer: String? = null, friendlyName: String = "") {
        if (!preferences.getBoolean("registered", false) || activeOrigin.isEmpty()) {
            showNotice("请先登记本机，再添加远端设备")
            return
        }
        val origin = activeOrigin
        val content = column(dp(16))
        val remoteId = field("对方客户端显示的设备 ID", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        val alias = field("本机显示名称", InputType.TYPE_CLASS_TEXT).apply { setText(friendlyName) }
        if (peer == null) content.addView(remoteId)
        content.addView(alias)
        val dialog = AlertDialog.Builder(this).setTitle(if (peer == null) "添加设备" else "修改设备名称")
            .setView(content).setNegativeButton("取消", null).setPositiveButton("保存", null).show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            if (origin != activeOrigin) {
                dialog.dismiss()
                return@setOnClickListener
            }
            val target = peer ?: remoteId.text.toString().trim()
            if (!identity.validContact(target)) {
                remoteId.error = "请输入另一台设备的完整 ID"
                return@setOnClickListener
            }
            val name = alias.text.toString().trim()
            if (name.length !in 1..64 || name.any(Char::isISOControl)) {
                alias.error = "请输入 1 至 64 个字符的设备名称"
                return@setOnClickListener
            }
            if (!runCatching { identity.saveContact(origin, target, name) }.getOrDefault(false)) {
                showNotice("无法保存设备，请检查本机设备列表是否已满")
                return@setOnClickListener
            }
            groupFilter = null
            refreshGroups(origin)
            if (signaling.ready) requestDevicePresence()
            dialog.dismiss()
        }
    }

    private fun showCachedDevices() {
        onlineDeviceIds = emptySet()
        showDevices(identity.localDevices(activeOrigin), cached = true)
    }

    private fun showDevices(event: JSONObject, cached: Boolean = false) {
        devices.removeAllViews()
        val entries = event.optJSONArray("devices") ?: run {
            discardDesktopOffer()
            return
        }
        val origin = activeOrigin
        val groups = identity.deviceGroups(origin)
        val hidden = identity.hiddenDevices(origin)
        val groupChoices = groups.groups
        if (groupFilter != null && groupFilter != "" && groupChoices.none { it.id == groupFilter }) groupFilter = null
        data class Entry(val id: String, val name: String, val online: Boolean, val fav: Boolean, val recent: Long)
        val parsed = ArrayList<Entry>()
        val removed = ArrayList<Pair<String, String>>()
        for (index in 0 until minOf(entries.length(), 200)) {
            val device = entries.optJSONObject(index) ?: continue
            val peer = device.optString("id")
            if ((!cached && peer == identity.id) || runCatching { fromBase64(peer, 32).size != 32 }.getOrDefault(true)) continue
            val name = deviceName(device)
            if (peer in hidden) {
                removed.add(peer to name)
                continue
            }
            parsed.add(
                Entry(
                    peer, name, !cached && device.optBoolean("online"),
                    identity.isFavorite(activeOrigin, peer),
                    identity.lastConnectedAt(activeOrigin, peer)
                )
            )
        }
        parsed.sortWith(
            compareByDescending<Entry> { it.fav }
                .thenByDescending { it.online }
                .thenByDescending { it.recent }
                .thenBy { it.name }
        )
        if (parsed.isNotEmpty() || groupChoices.isNotEmpty()) {
            val groupTitle = when (groupFilter) {
                null -> DeviceGroups.allDevicesName
                "" -> DeviceGroups.ungroupedName
                else -> groupChoices.first { it.id == groupFilter }.name
            }
            devices.addView(row().apply {
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, 0, 0, dp(10))
                addView(button("$groupTitle ▾") { chooseDeviceGroupFilter(origin, groupChoices) }.apply {
                    isAllCaps = false
                    contentDescription = "设备分组筛选，当前：$groupTitle"
                }, weighted().apply { marginEnd = dp(8) })
                addView(button("管理分组") { manageDeviceGroups(origin) })
            })
        }
        if (removed.isNotEmpty()) {
            devices.addView(button("已删除设备（${removed.size}）") { showRemovedDevices(origin, removed) })
        }
        val visible = parsed.filter { entry -> groupFilter == null || groups.groupFor(entry.id)?.id.orEmpty() == groupFilter }
        val trusted = visible.filter { (it.online || cached) && identity.quickPermissions(origin, it.id) != null }
        val nextPeer = trusted.maxByOrNull { it.recent }?.id
        val target = nextPeer?.let { DesktopOfferTarget(origin, it, identity.savedAudioMode(origin, it) == AudioMode.SILENT) }
        suggestedDesktopOffer = target
        scheduleDesktopOffer(target)
        for (entry in visible) {
            val peer = entry.id
            val deviceName = entry.name
            val online = entry.online
            val saved = identity.quickPermissions(activeOrigin, peer)
            val mac = identity.savedMac(activeOrigin, peer)
            val star = if (entry.fav) "★ " else ""
            val availability = deviceAvailability(cached, online, saved != null)
            val stateText = availability.label
            val canTap = availability.canTap
            val hint = when {
                saved == null -> "连接设置"
                cached -> "已配对，正在确认在线状态"
                else -> "一键连接"
            }
            val groupLabel = groups.groupFor(peer)?.name?.let { " · $it" }.orEmpty()

            // UU-style Light Device Hero Card (Matches Screenshot 5)
            val card = column().apply {
                background = pillDrawable(cardSurface, dp(16).toFloat(), cardBorder)
                elevation = dp(2).toFloat()
            }

            // Card Top Bar: [● 在线]  DeviceName  [⋮]
            val header = row().apply {
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(14), dp(12), dp(8), dp(10))
            }
            val onConnectTap: () -> Unit = {
                if (origin == activeOrigin) {
                    if ((cached || !mediaReady) && identity.quickPermissions(origin, peer) != null) {
                        DeviceShortcutTarget.parse(origin, peer)?.let(::queueDeviceConnection)
                    } else if (online && signaling.ready && !beginRememberedConnection(origin, peer, deviceName)) {
                        pairDialog(peer, deviceName, online)
                    }
                }
            }
            val badge = TextView(this).apply {
                val badgeText = "● $stateText"
                text = android.text.SpannableString(badgeText).apply {
                    setSpan(
                        android.text.style.ForegroundColorSpan(when {
                            online -> Color.rgb(34, 197, 94)
                            canTap -> Color.rgb(70, 154, 255)
                            else -> Color.rgb(156, 163, 175)
                        }),
                        0, 1, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
                    )
                }
                textSize = 11.5f
                setTypeface(null, android.graphics.Typeface.BOLD)
                setTextColor(if (canTap) Color.WHITE else Color.rgb(107, 114, 128))
                background = pillDrawable(
                    fill = if (canTap) Color.rgb(24, 29, 39) else Color.rgb(236, 239, 244),
                    radius = dp(12).toFloat(),
                    stroke = Color.TRANSPARENT,
                )
                setPadding(dp(10), dp(4), dp(10), dp(4))
            }
            header.addView(badge, LinearLayout.LayoutParams(-2, -2).apply { marginEnd = dp(10) })
            val titleView = TextView(this).apply {
                text = "$star$deviceName"
                textSize = 18f
                setTypeface(null, android.graphics.Typeface.BOLD)
                setTextColor(screenForeground)
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                setOnClickListener { onConnectTap() }
                isClickable = canTap
                setOnLongClickListener {
                    pairDialog(peer, deviceName, online)
                    true
                }
            }
            header.addView(titleView, LinearLayout.LayoutParams(0, -2, 1f))
            val moreMenuBtn = Button(this).apply {
                text = "⋮"
                textSize = 18f
                setTextColor(screenMuted)
                background = pillDrawable(Color.TRANSPARENT, dp(8).toFloat(), Color.TRANSPARENT)
                minWidth = dp(36)
                minimumWidth = dp(36)
                minHeight = dp(36)
                minimumHeight = dp(36)
                setPadding(dp(6), 0, dp(6), 0)
                contentDescription = "$deviceName 设置"
                setOnClickListener { pairDialog(peer, deviceName, online) }
            }
            header.addView(moreMenuBtn)
            card.addView(header)

            // Hero Dark Desktop Banner — 1-tap connect (preserves exact host_name + 在线 · 一键连接 text for tests)
            val heroBg = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                if (canTap) intArrayOf(Color.rgb(34, 62, 118), Color.rgb(19, 30, 54), Color.rgb(13, 20, 36))
                else intArrayOf(Color.rgb(66, 74, 88), Color.rgb(42, 48, 59)),
            ).apply {
                cornerRadius = dp(12).toFloat()
            }
            val heroCta = Button(this).apply {
                text = if (canTap) {
                    "$star$deviceName\n$stateText · $hint$groupLabel\n进入桌面 ›"
                } else {
                    "$star$deviceName\n$stateText · $hint$groupLabel"
                }
                textSize = 14f
                isAllCaps = false
                setLineSpacing(dp(4).toFloat(), 1f)
                gravity = Gravity.CENTER
                setTextColor(if (canTap) Color.WHITE else Color.rgb(210, 218, 230))
                background = heroBg
                isEnabled = canTap
                setPadding(dp(16), dp(22), dp(16), dp(22))
                setOnClickListener { onConnectTap() }
                setOnLongClickListener {
                    pairDialog(peer, deviceName, online)
                    true
                }
            }
            card.addView(heroCta, LinearLayout.LayoutParams(-1, dp(138)).apply {
                leftMargin = dp(12)
                rightMargin = dp(12)
            })

            // Attached 4-Segment Action Dock (文件传输 | 观看模式 | 端口映射/开机 | 更多)
            val divider = View(this).apply { setBackgroundColor(Color.rgb(238, 242, 247)) }
            card.addView(divider, LinearLayout.LayoutParams(-1, dp(1)).apply { topMargin = dp(10) })

            val dock = row().apply {
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(4), dp(4), dp(4), dp(6))
            }
            fun dockButton(labelText: String, enabled: Boolean, desc: String? = null, action: () -> Unit): Button =
                Button(this).apply {
                    text = labelText
                    textSize = 12.5f
                    isAllCaps = false
                    setTextColor(if (enabled) screenForeground else Color.rgb(176, 184, 198))
                    background = pillDrawable(Color.TRANSPARENT, dp(8).toFloat(), Color.TRANSPARENT)
                    minHeight = dp(42)
                    minimumHeight = dp(42)
                    minWidth = 0
                    minimumWidth = 0
                    setPadding(dp(4), dp(8), dp(4), dp(8))
                    isEnabled = enabled
                    if (desc != null) contentDescription = desc
                    setOnClickListener { action() }
                }

            val canFiles = online && identity.allowsStandaloneFiles(origin, peer)
            dock.addView(dockButton("文件传输", canFiles, if (canFiles) "$deviceName 文件传输" else null) {
                if (activeOrigin == origin) {
                    begin(peer, null, SessionPermissions(input = false, files = true),
                        quickConnect = true, fileOnly = true, peerName = deviceName)
                }
            }, weighted())

            val canWatch = online && saved != null
            dock.addView(dockButton("观看模式", canWatch, if (canWatch) "$deviceName 仅观看" else null) {
                if (origin == activeOrigin && signaling.ready && identity.quickPermissions(origin, peer) != null) {
                    begin(peer, null, SessionPermissions.viewOnly, quickConnect = true,
                        viewingConnection = true, peerName = deviceName)
                }
            }, weighted())

            if (!cached && !online && mac != null) {
                val onlineRelays = parsed.filter { it.online && it.id != peer }
                dock.addView(dockButton("远程开机", true, "$deviceName 远程开机") {
                    if (onlineRelays.isEmpty()) {
                        status("正在发送局域网唤醒包（$mac）…")
                        background.execute {
                            val ok = WakeOnLan.sendMagicPacket(mac)
                            main.post { status(if (ok) "已向 $deviceName（$mac）发送唤醒包" else "唤醒包发送失败，请检查 Wi-Fi") }
                        }
                    } else {
                        val options = listOf("本机局域网直发唤醒") + onlineRelays.map { "通过「${it.name}」异地代理唤醒" }
                        AlertDialog.Builder(this).setTitle("远程唤醒 $deviceName ($mac)")
                            .setItems(options.toTypedArray()) { _, which ->
                                if (which == 0) {
                                    status("正在发送局域网唤醒包（$mac）…")
                                    background.execute {
                                        val ok = WakeOnLan.sendMagicPacket(mac)
                                        main.post { status(if (ok) "已向 $deviceName（$mac）发送唤醒包" else "唤醒包发送失败，请检查 Wi-Fi") }
                                    }
                                } else {
                                    val relay = onlineRelays[which - 1]
                                    val req = JSONObject().put("mac", mac).put("issuedAt", System.currentTimeMillis())
                                    val sent = signaling.relay(relay.id, "wol", randomId(16), req)
                                    status(if (sent) "已请求「${relay.name}」代发唤醒包（$mac）…" else "无法发送代理唤醒请求")
                                }
                            }.setNegativeButton("取消", null).show()
                    }
                }, weighted())
            } else {
                val canTcp = online && saved?.input == true
                dock.addView(dockButton("端口映射", canTcp) {
                    if (origin == activeOrigin && signaling.ready) {
                        begin(peer, null, SessionPermissions(input = true, clipboard = false, files = false),
                            quickConnect = true, tcpOnly = true, peerName = deviceName)
                    }
                }, weighted())
            }

            dock.addView(dockButton("更多", true) { pairDialog(peer, deviceName, online) }, weighted())
            card.addView(dock)
            devices.addView(card, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(14) })
        }
        if (visible.isEmpty()) {
            val message = if (groupFilter == null) "点「添加设备」，填入对方客户端显示的设备 ID" else "这个分组还没有设备"
            devices.addView(label(message, 14f).apply {
                setTextColor(screenMuted)
                gravity = Gravity.CENTER
                background = pillDrawable(cardSurface, dp(14).toFloat(), cardBorder)
                setPadding(dp(18), dp(32), dp(18), dp(32))
            })
        }
    }

    private fun deviceName(device: JSONObject): String =
        device.optString("name", "设备").filterNot(Char::isISOControl).take(64)

    private fun refreshGroups(origin: String) {
        if (origin != activeOrigin) return
        if (lastDevicesEvent == null) showCachedDevices()
        else {
            val local = identity.localDevices(origin, onlineDeviceIds)
            lastDevicesEvent = local
            showDevices(local)
        }
    }

    private fun showRemovedDevices(origin: String, removed: List<Pair<String, String>>) {
        val labels = removed.map { (peer, name) -> "$name · ${peer.takeLast(8)}" }
        AlertDialog.Builder(this).setTitle("恢复设备到列表")
            .setItems(labels.toTypedArray()) { _, index ->
                if (origin == activeOrigin) {
                    if (identity.restoreDevice(origin, removed[index].first)) {
                        groupFilter = null
                        refreshGroups(origin)
                        if (signaling.ready) requestDevicePresence()
                    } else showNotice("无法恢复设备，请重试")
                }
            }.setNegativeButton("取消", null).show()
    }

    private fun chooseDeviceGroupFilter(origin: String, groups: List<DeviceGroup>) {
        val options = listOf(null to DeviceGroups.allDevicesName, "" to DeviceGroups.ungroupedName) +
            groups.map { it.id to it.name }
        AlertDialog.Builder(this).setTitle("设备分组")
            .setItems(options.map { it.second }.toTypedArray()) { _, index ->
                if (origin == activeOrigin) {
                    groupFilter = options[index].first
                    refreshGroups(origin)
                }
            }.setNegativeButton("取消", null).show()
    }

    private fun manageDeviceGroups(origin: String) {
        val groups = identity.deviceGroups(origin).groups
        AlertDialog.Builder(this).setTitle("管理分组")
            .setItems((listOf(DeviceGroups.createGroupName) + groups.map { it.name }).toTypedArray()) { _, index ->
                if (index == 0) editDeviceGroupName(origin) else editDeviceGroup(origin, groups[index - 1])
            }.setNegativeButton("关闭", null).show()
    }

    private fun editDeviceGroup(origin: String, group: DeviceGroup) {
        AlertDialog.Builder(this).setTitle(group.name)
            .setItems(arrayOf("重命名", "删除分组")) { _, index ->
                if (index == 0) editDeviceGroupName(origin, group) else {
                    AlertDialog.Builder(this).setTitle("删除分组")
                        .setMessage("「${group.name}」中的设备将移回未分组。")
                        .setNegativeButton("取消", null)
                        .setPositiveButton("删除") { _, _ ->
                            identity.saveDeviceGroups(origin, identity.deviceGroups(origin).delete(group.id))
                            refreshGroups(origin)
                        }.show()
                }
            }.setNegativeButton("取消", null).show()
    }

    private fun editDeviceGroupName(
        origin: String,
        group: DeviceGroup? = null,
        assignPeer: String? = null,
        changed: (String) -> Unit = {},
    ) {
        val input = field("分组名称", InputType.TYPE_CLASS_TEXT).apply { setText(group?.name.orEmpty()) }
        val shown = AlertDialog.Builder(this).setTitle(if (group == null) DeviceGroups.createGroupName else "重命名分组")
            .setView(column(dp(16)).apply { addView(input) })
            .setNegativeButton("取消", null).setPositiveButton("保存", null).show()
        shown.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            try {
                val old = identity.deviceGroups(origin)
                val value = input.text.toString()
                val updated = if (group == null) {
                    val (created, newGroup) = old.create(value)
                    if (assignPeer == null) created else created.assign(assignPeer, newGroup.id)
                } else old.rename(group.id, value)
                identity.saveDeviceGroups(origin, updated)
                assignPeer?.let { changed(updated.groupFor(it)?.name ?: DeviceGroups.ungroupedName) }
                shown.dismiss()
                refreshGroups(origin)
            } catch (error: IllegalArgumentException) {
                input.error = error.message
            }
        }
    }

    private fun assignDeviceGroup(origin: String, peer: String, changed: (String) -> Unit) {
        val groups = identity.deviceGroups(origin).groups
        val options = listOf(DeviceGroups.ungroupedName) + groups.map { it.name } + DeviceGroups.createGroupName
        AlertDialog.Builder(this).setTitle("移动到分组").setItems(options.toTypedArray()) { _, index ->
            if (index == options.lastIndex) {
                editDeviceGroupName(origin, assignPeer = peer, changed = changed)
            } else {
                val id = groups.getOrNull(index - 1)?.id
                val current = identity.deviceGroups(origin)
                if (id != null && current.groups.none { it.id == id }) return@setItems
                val updated = current.assign(peer, id)
                identity.saveDeviceGroups(origin, updated)
                changed(updated.groupFor(peer)?.name ?: DeviceGroups.ungroupedName)
                refreshGroups(origin)
            }
        }.setNegativeButton("取消", null).show()
    }

    private fun physicalKeyboardDialog(origin: String, peer: String) {
        val draft = identity.savedPhysicalKeyMap(origin, peer).toMutableMap()
        val content = column(dp(16))
        val rules = column()
        val choices = physicalKeyLabels.keys.toList()
        fun labelFor(code: String) = physicalKeyLabels.getValue(code)

        val add = button("添加映射") {}
        fun refreshRows() {
            rules.removeAllViews()
            if (draft.isEmpty()) rules.addView(label("使用键盘默认按键。", 14f))
            for ((source, target) in draft.entries.sortedBy { choices.indexOf(it.key) }) {
                val line = row()
                line.addView(label("${labelFor(source)} → ${labelFor(target)}", 16f), weighted())
                line.addView(button("移除") {
                    draft.remove(source)
                    refreshRows()
                }.apply { contentDescription = "移除 ${labelFor(source)} 的映射" })
                rules.addView(line)
            }
            add.isEnabled = draft.size < maxPhysicalOverrides
        }
        add.setOnClickListener {
            val available = choices.filterNot(draft::containsKey)
            selectPhysicalKey("选择本机实体键", available) { source ->
                selectPhysicalKey("选择发送到电脑的键", choices.filterNot { it == source }) { target ->
                    draft[source] = target
                    refreshRows()
                }
            }
        }
        content.addView(rules)
        content.addView(add)
        refreshRows()
        val scroll = ScrollView(this).apply { addView(content) }
        val shown = AlertDialog.Builder(this).setTitle("实体键盘映射")
            .setView(scroll)
            .setNeutralButton("恢复默认", null)
            .setNegativeButton("取消", null)
            .setPositiveButton("保存映射", null)
            .show()
        shown.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
            draft.clear()
            refreshRows()
        }
        shown.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val map = draft.toMap()
            if (!identity.savePhysicalKeyMap(origin, peer, map)) {
                showNotice("无法保存键盘映射，请重试")
                return@setOnClickListener
            }
            if (activeOrigin == origin && activePeerId == peer) attempt?.updatePhysicalKeyMap(map)
            shown.dismiss()
        }
    }

    private fun selectPhysicalKey(title: String, choices: List<String>, select: (String) -> Unit) {
        AlertDialog.Builder(this).setTitle(title)
            .setItems(choices.map(physicalKeyLabels::getValue).toTypedArray()) { _, index -> select(choices[index]) }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun pairDialog(peer: String, friendlyName: String, online: Boolean) {
        deviceSettingsDialog?.dismiss()
        cancelReconnect()
        cancelDeviceShortcut()
        shortcutPreflightError = null
        val origin = activeOrigin
        val needsCode = identity.requiresFreshCode(origin, peer)
        val remembered = identity.quickPermissions(origin, peer)
        val permissions = remembered ?: SessionPermissions()
        val dialogContent = column(dp(16))
        val code = field(" Windows 上生成的配对码或手机屏幕共享码", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        if (!needsCode) code.hint = "可选，被控设备上的新配对码"
        dialogContent.addView(code)
        if (remembered == null) {
            dialogContent.addView(label("在 Windows 上勾选长期信任后，可直接点设备连接。", 13f))
        }
        val allow = CheckBox(this).apply { text = "请求操控键盘和鼠标"; isChecked = permissions.input }
        dialogContent.addView(allow)
        val clipboard = CheckBox(this).apply { text = "请求剪贴板（图片需逐次确认）"; isChecked = permissions.clipboard }
        dialogContent.addView(clipboard)
        val files = CheckBox(this).apply { text = "请求双向文件传输"; isChecked = permissions.files }
        dialogContent.addView(files)
        dialogContent.addView(label("声音模式", 14f))
        var audioMode = identity.savedAudioMode(origin, peer)
        dialogContent.addView(audioModeChoices(audioMode) { audioMode = it })
        dialogContent.addView(button("实体键盘映射") { physicalKeyboardDialog(origin, peer) })
        dialogContent.addView(button("修改设备名称") {
            deviceSettingsDialog?.dismiss()
            editLocalDevice(peer, friendlyName)
        })
        val wirelessDisplayBtn = if (online && remembered != null && remembered.input) {
            Button(this).apply { text = "作为 Windows 无线副屏连接" }
        } else null
        wirelessDisplayBtn?.let(dialogContent::addView)
        val tcpOnlyBtn = if (online && remembered != null && remembered.input) {
            Button(this).apply { text = "独立 TCP 端口映射（无画面）" }
        } else null
        tcpOnlyBtn?.let(dialogContent::addView)
        val pinShortcut = remembered?.let { Button(this).apply { text = "添加到桌面" } }
        pinShortcut?.let(dialogContent::addView)
        if (online) dialogContent.addView(button("观看手机屏幕") {
            deviceSettingsDialog?.dismiss()
            watchPhoneScreen(origin, peer, friendlyName)
        })
        dialogContent.addView(label("远控优先使用 UDP P2P，双方允许时可回退到中继。独立文件传输使用 UDP 直连。", 13f))
        val favorite = CheckBox(this).apply {
            text = "收藏置顶该设备"
            isChecked = identity.isFavorite(origin, peer)
        }
        dialogContent.addView(favorite)
        dialogContent.addView(Button(this).apply {
            fun showGroup(name: String) { text = "分组：$name" }
            isAllCaps = false
            showGroup(identity.deviceGroups(origin).groupFor(peer)?.name ?: DeviceGroups.ungroupedName)
            setOnClickListener { assignDeviceGroup(origin, peer, ::showGroup) }
        })
        val macField = field("局域网唤醒 MAC（连接后自动获取，可选）", InputType.TYPE_CLASS_TEXT).apply {
            setText(identity.savedMac(origin, peer).orEmpty())
        }
        dialogContent.addView(macField)
        val dialog = AlertDialog.Builder(this).setTitle(friendlyName)
            .setView(ScrollView(this).apply { addView(dialogContent) })
            .setNegativeButton("保存/关闭", null)
        if (online) dialog.setPositiveButton("连接", null)
        dialog.setNeutralButton("删除设备") { _, _ ->
            AlertDialog.Builder(this).setTitle("删除设备")
                .setMessage("从这台手机的列表删除「$friendlyName」，并清除本机保存的配对授权。可在「已删除设备」恢复显示。")
                .setNegativeButton("取消", null)
                .setPositiveButton("删除") { _, _ ->
                    if (origin == activeOrigin && forgetPeer(origin, peer, fileOnly = false, hideFromList = true)) {
                        androidScreenShare?.revoke(peer)
                        endPeerSessions(origin, peer, "已删除该设备的本机配对", notify = true)
                        deviceSettingsDialog?.dismiss()
                    }
                }.show()
        }
        val shown = dialog.show()
        deviceSettingsDialog = shown
        shown.setOnDismissListener {
            code.text.clear()
            if (deviceSettingsDialog === shown) deviceSettingsDialog = null
        }
        pinShortcut?.setOnClickListener {
            if (deviceSettingsDialog === shown && shown.isShowing &&
                requestDeviceShortcut(origin, peer, friendlyName)) shown.dismiss()
        }
        wirelessDisplayBtn?.setOnClickListener {
            if (deviceSettingsDialog === shown && shown.isShowing && remembered != null) {
                shown.dismiss()
                wirelessDisplaySettingsDialog { w, h, hz, viewOnly ->
                    pendingWirelessViewOnly = viewOnly
                    begin(
                        peer, null, remembered, quickConnect = true, peerName = friendlyName,
                        wirelessDisplaySpec = Triple(w, h, hz),
                    )
                }
            }
        }
        tcpOnlyBtn?.setOnClickListener {
            if (deviceSettingsDialog === shown && shown.isShowing && remembered != null) {
                shown.dismiss()
                begin(peer, null, SessionPermissions(input = true), quickConnect = true, tcpOnly = true, peerName = friendlyName)
            }
        }
        fun saveConnectionOptions(): Boolean {
            if (identity.saveAudioMode(origin, peer, audioMode)) return true
            showNotice("无法保存连接设置，请重试")
            return false
        }
        shown.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener {
            if (!saveConnectionOptions()) return@setOnClickListener
            identity.setFavorite(origin, peer, favorite.isChecked)
            val macText = macField.text.toString().trim()
            if (macText.isEmpty()) identity.saveMac(origin, peer, null)
            else WakeOnLan.normalizeMac(macText)?.let { identity.saveMac(origin, peer, it) }
            shown.dismiss()
            refreshGroups(origin)
        }
        if (!online) return
        shown.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val provided = code.text.toString().trim()
            val secret = if (!needsCode && provided.isEmpty()) null else runCatching {
                fromBase64(provided, 16).also { require(it.size == 16) }
            }.getOrNull()
            if ((needsCode || provided.isNotEmpty()) && secret == null) {
                code.error = "请输入被控设备显示的完整配对码"
                return@setOnClickListener
            }
            if (activeOrigin == origin && !saveConnectionOptions()) {
                secret?.fill(0)
                return@setOnClickListener
            }
            code.text.clear()
            shown.dismiss()
            if (activeOrigin == origin) {
                identity.setFavorite(origin, peer, favorite.isChecked)
                val macText = macField.text.toString().trim()
                if (macText.isNotEmpty()) WakeOnLan.normalizeMac(macText)?.let { identity.saveMac(origin, peer, it) }
                begin(peer, secret, SessionPermissions(allow.isChecked, clipboard.isChecked, files.isChecked))
            } else {
                secret?.fill(0)
            }
        }
    }

    private fun forgetPeer(origin: String, peer: String, fileOnly: Boolean, hideFromList: Boolean = false): Boolean {
        if (!fileOnly) {
            if (reconnectRequest?.let { it.origin == origin && it.peer == peer } == true) cancelReconnect()
            if (shortcutTarget?.let { it.origin == origin && it.peer == peer } == true) cancelDeviceShortcut()
        }
        val saved = runCatching {
            if (fileOnly) identity.forgetFileAuthorization(origin, peer) else identity.forget(origin, peer, hideFromList)
        }.isSuccess
        if (origin == activeOrigin) {
            if (!saved) showNotice("无法保存设备授权变更，请重试")
            refreshGroups(origin)
            if (signaling.ready) requestDevicePresence()
        }
        return saved
    }

    private fun endPeerSessions(origin: String, peer: String, reason: String, notify: Boolean) {
        fileAttempt?.takeIf { it.connectsTo(origin, peer) }?.close(notifyPeer = notify, reason = reason)
        attempt?.takeIf { it.connectsTo(origin, peer) }?.close(notifyPeer = notify, reason = reason)
    }

    private fun watchPhoneScreen(origin: String, peer: String, friendlyName: String) {
        val code = field("首次连接请输入手机屏幕共享码", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val trusted = identity.quickPermissions(origin, peer) != null
        if (trusted) code.hint = "共享码（之前已授权时可留空）"
        val content = column(dp(16)).apply {
            addView(label("在 $friendlyName 上选择「共享本机屏幕」，允许 Android 录屏并选中这台设备。", 14f))
            addView(code)
        }
        val dialog = AlertDialog.Builder(this).setTitle("观看手机屏幕")
            .setView(content).setNegativeButton("取消", null).setPositiveButton("观看", null).show()
        deviceSettingsDialog = dialog
        dialog.setOnDismissListener {
            code.text.clear()
            if (deviceSettingsDialog === dialog) deviceSettingsDialog = null
        }
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val entered = code.text.toString().trim()
            val secret = entered.takeIf(String::isNotEmpty)?.let {
                runCatching { fromBase64(it, 16) }.getOrNull()?.takeIf { value -> value.size == 16 }
            }
            if ((!trusted || entered.isNotEmpty()) && secret == null) {
                code.error = "请输入共享设备显示的完整共享码"
                return@setOnClickListener
            }
            dialog.dismiss()
            if (origin != activeOrigin) {
                secret?.fill(0)
                return@setOnClickListener
            }
            begin(peer, secret, SessionPermissions.viewOnly, quickConnect = secret == null, peerName = friendlyName,
                requireAndroidShare = true)
        }
    }

    private fun requestDeviceShortcut(origin: String, peer: String, friendlyName: String): Boolean {
        val target = DeviceShortcutTarget.parse(origin, peer)
        if (target == null) {
            showNotice("设备标识无效，无法添加快捷方式")
            return false
        }
        deviceShortcutPreflightError(target)?.let {
            showNotice(it)
            return false
        }
        return try {
            DeviceShortcutLaunchActivity.requestPin(this, target, friendlyName).also { requested ->
                if (!requested) {
                    showNotice("当前桌面不支持添加快捷方式")
                }
            }
        } catch (_: RuntimeException) {
            showNotice("无法添加到桌面，请重试")
            false
        }
    }

    private fun beginRememberedConnection(origin: String, peer: String, peerName: String): Boolean {
        if (origin != activeOrigin || !signaling.ready) return false
        val permissions = identity.quickPermissions(origin, peer) ?: return false
        begin(peer, null, permissions, quickConnect = true, peerName = peerName)
        return true
    }

    private fun scheduleDesktopOffer(suggestion: DesktopOfferTarget?) {
        val target = shortcutTarget?.let {
            DesktopOfferTarget(it.origin, it.peer, identity.savedAudioMode(it.origin, it.peer) == AudioMode.SILENT)
        } ?: suggestion
        // A brief task switch can retain only an already authenticated, data-only login.
        if (!foreground && target != null && preparedDesktopOffer?.target == target &&
            preparedDesktopOffer?.available() == true && signaling.ready && target.peer in onlineDeviceIds &&
            target.origin == activeOrigin && identity.quickPermissions(target.origin, target.peer) != null) return
        if (target != null && preparedDesktopOffer?.target == target && canPrepareDesktopOffer() &&
            signaling.ready && target.peer in onlineDeviceIds) return
        discardDesktopOffer()
        if (target == null || !canPrepareDesktopOffer() || !signaling.ready || target.peer !in onlineDeviceIds ||
            (target == failedLoginTarget && SystemClock.elapsedRealtime() < retryLoginAfter)) return
        val task = Runnable {
            prepareDesktopOfferTask = null
            if (canPrepareDesktopOffer() && activeOrigin == target.origin && signaling.ready && target.peer in onlineDeviceIds &&
                identity.quickPermissions(target.origin, target.peer) != null) {
                preparedDesktopOffer = runCatching {
                    PreparedDesktopOffer.create(factory, main, target, signaling, identity, ::sessionHdrDecoder) { failed ->
                        if (preparedDesktopOffer === failed) {
                            val renew = failed.connected()
                            discardDesktopOffer()
                            if (renew) scheduleDesktopOffer(suggestedDesktopOffer)
                            else {
                                failedLoginTarget = target
                                retryLoginAfter = SystemClock.elapsedRealtime() + 30_000L
                            }
                        }
                    }
                }.getOrNull()
            }
        }
        prepareDesktopOfferTask = task
        main.post(task)
    }

    private fun canPrepareDesktopOffer(): Boolean = mediaReady && foreground && !destroying &&
        attempt == null && fileAttempt == null && !inSession && lobbyView.visibility == View.VISIBLE &&
        reconnectRequest == null && androidScreenShare?.busy() != true

    private fun takeDesktopOffer(target: DesktopOfferTarget?): PreparedDesktopOffer? {
        prepareDesktopOfferTask?.let(main::removeCallbacks)
        prepareDesktopOfferTask = null
        val prepared = preparedDesktopOffer ?: return null
        preparedDesktopOffer = null
        if (prepared.target == target && prepared.available()) return prepared
        prepared.discard()
        return null
    }

    private fun discardDesktopOffer() { takeDesktopOffer(null) }

    private fun begin(
        peer: String,
        secret: ByteArray?,
        permissions: SessionPermissions,
        quickConnect: Boolean = false,
        recovery: ReconnectRequest? = null,
        fileOnly: Boolean = false,
        tcpOnly: Boolean = false,
        viewingConnection: Boolean = false,
        peerName: String = "",
        wirelessDisplaySpec: Triple<Int, Int, Int>? = null,
        requireAndroidShare: Boolean = false,
    ) {
        if (!mediaReady) {
            secret?.fill(0)
            status(mediaStartupError ?: "正在准备音视频，请稍后再试")
            return
        }
        if (androidScreenShare?.busy() == true) {
            secret?.fill(0)
            status("请先停止本机屏幕共享")
            return
        }
        cancelReconnect()
        cancelDeviceShortcut()
        shortcutPreflightError = null
        if (!signaling.ready) {
            secret?.fill(0)
            return
        }
        if (fileOnly && (secret != null || !hasReconnectGrant(activeOrigin, peer, permissions, true))) {
            secret?.fill(0)
            status("请先配对并取得电脑的长期文件传输授权")
            return
        }
        if (tcpOnly && (secret != null || identity.quickPermissions(activeOrigin, peer)?.input != true)) {
            secret?.fill(0)
            status("独立端口映射需要电脑已长期授权操控权限")
            return
        }
        val parallelFile = fileOnly && attempt != null && attempt?.fileOnly == false
        if (fileOnly) fileAttempt?.close()
        else attempt?.close()
        directFailureReport = null
        directFailureButton.visibility = View.GONE
        val dataOnly = fileOnly || tcpOnly
        val audioMode = if (dataOnly) AudioMode.SYNCHRONIZED
            else recovery?.audioMode ?: identity.savedAudioMode(activeOrigin, peer)
        val sessionOrigin = activeOrigin
        val lowLatency = audioMode == AudioMode.SILENT
        val prepared = takeDesktopOffer(
            DesktopOfferTarget(sessionOrigin, peer, lowLatency).takeIf {
                quickConnect && secret == null && !dataOnly && recovery == null && wirelessDisplaySpec == null &&
                    !requireAndroidShare && identity.quickPermissions(sessionOrigin, peer) != null
            },
        )
        if (!parallelFile) {
            activePeerId = peer
            sessionUsesWirelessDisplay = wirelessDisplaySpec != null
        }
        if (wirelessDisplaySpec == null) pendingWirelessViewOnly = null
        identity.markConnected(activeOrigin, peer)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val videoSink = when {
            fileOnly -> {
                if (!parallelFile) decodedFrameCadence = null
                showFileWorkspace(peerName)
                VideoSink { }
            }
            tcpOnly -> {
                decodedFrameCadence = null
                tcpSessionButton.visibility = View.VISIBLE
                VideoSink { }
            }
            else -> {
                showDesktopSession(peer, permissions == SessionPermissions.viewOnly || recovery?.viewOnly == true,
                    lowLatency, requireAndroidShare)
                val cadence = DecodedFrameCadence()
                decodedFrameCadence = cadence
                presentedFrameRate = if (observesFirstSwap) PresentedFrameRate() else null
                sessionVideoSink(++viewerGeneration, cadence)
            }
        }
        var tcpAutoOpened = false
        var session: RemoteSession? = null
        try {
            val isOwner: () -> Boolean = { if (fileOnly) session === fileAttempt else session === attempt }
            session = RemoteSession(
                this, identity, signaling, activeOrigin, peer, secret, permissions, quickConnect,
                recovery?.oldSession, recovery?.expiresAt,
                videoSink,
                { text -> if (fileOnly && parallelFile) fileConnectionView.text = text else status(text) },
                { value -> if (session === attempt) clipboardReceived(value) },
                ::qualityResult, ::restoreQuality, ::decodedQuality,
                ::videoDeliveryUpdated, ::hostVideoUpdated, ::iceDiagnosticsUpdated,
                ::displaysReceived, ::displaySwitchUpdated, ::privacyStateReceived, ::hostMacsReceived, ::powerResultReceived,
                ::quickLatencyUpdated,
                { requestDevicePresence() },
                ::showTransferStatus, { offer -> session?.takeIf { isOwner() }?.let { confirmIncoming(it, offer) } },
                { reason -> if (fileOnly) endedFileSession(session, reason) else ended(reason) },
                factory,
                omitStartBitrateHint = omitStartBitrateHint,
                pointerRefreshHz = (if (Build.VERSION.SDK_INT >= 30) display else @Suppress("DEPRECATION") windowManager.defaultDisplay)
                    ?.refreshRate ?: 60f,
                fileOnly = fileOnly,
                tcpOnly = tcpOnly,
                viewingConnection = viewingConnection,
                lowLatency = lowLatency,
                onFileReady = { available -> if (fileOnly && isOwner()) fileAvailability(available) },
                onDirectFailure = {
                    directFailureReport = it
                    directFailureButton.visibility = View.VISIBLE
                },
                separateAudio = audioMode == AudioMode.SEPARATE,
                onSeparateAudio = { enabled ->
                    separateAudioEnabled = enabled
                    refreshDiagnostics()
                },
                onNetworkHandoffStarted = { handle ->
                    if (session === attempt) clearPointerState()
                    onNetworkHandoffStarted(handle)
                },
                onClipboardImagePrompt = ::confirmClipboardImage,
                onClipboardImage = { clip -> session === attempt && canUseClipboard() && setClipboardImage(clip) },
                canReadClipboardImage = { session === attempt && canUseClipboard() },
                onFolderReady = { if (isOwner() && fileOnly) refreshFolderButton() },
                onFolderOffer = { offer -> session?.takeIf { isOwner() }?.let { confirmIncomingFolder(it, offer) } },
                onBrowseReady = { available ->
                    if (isOwner()) {
                        if (!available) {
                            remoteFileBrowser?.dismiss()
                            moreToolsPicker?.dismiss()
                        }
                        if (fileOnly) refreshFolderButton()
                    }
                },
                onBrowseOfferCancelled = { offer ->
                    if (isOwner()) cancelIncomingBrowse(offer)
                },
                onRemoteAppCatalogChanged = { if (session === attempt) remoteAppPicker?.dismiss() },
                onRemoteAppResult = { if (session === attempt) remoteAppResultReceived(it) },
                onScreenModeCatalogChanged = {
                    val activeSession = session?.takeIf { it === attempt }
                    if (activeSession != null) {
                        screenModePicker?.dismiss()
                        val catalog = activeSession.remoteScreenModes()
                        val peerId = activePeerId
                        if (catalog != null && peerId != null && isFollowLocalEnabled(activeOrigin, peerId) &&
                            followLocalAppliedDisplay != catalog.display && activeSession.canInput()) {
                            followLocalAppliedDisplay = catalog.display
                            applyAdaptiveScreenMode(activeSession, silent = true)
                        }
                    }
                },
                onScreenModeUpdate = { if (session === attempt) screenModeUpdated(it) },
                onViewModeChanged = {
                    session?.takeIf { it === attempt }?.let {
                        updateViewingMode(it)
                        refreshHdrPresentation()
                    }
                },
                onInkStopped = { if (session === attempt) setAnnotating(false) },
                onHostOutputMuteChanged = { _, _, notice ->
                    if (session === attempt) {
                        refreshDrawerDynamicState()
                        if (notice != null) showBanner(notice)
                        else if (moreToolsPicker?.isShowing == true) moreToolsPicker?.dismiss()
                    }
                },
                onTcpMappingStateChanged = {
                    val activeSession = session?.takeIf { it === attempt }
                    if (activeSession != null) {
                        if (tcpMappingDialog?.isShowing == true) {
                            tcpMappingDialog?.dismiss()
                            tcpMappingDialog(activeSession)
                        } else if (tcpOnly && !tcpAutoOpened && activeSession.tcpMappingState() != null) {
                            tcpAutoOpened = true
                            tcpMappingDialog(activeSession)
                        }
                    }
                },
                wirelessDisplaySpec = wirelessDisplaySpec,
                requireAndroidShare = requireAndroidShare,
                onVirtualDisplayStateChanged = { state ->
                    val activeSession = session?.takeIf { it === attempt }
                    if (activeSession != null) {
                        if (state.optBoolean("wirelessDisplay", false)) {
                            val preferViewOnly = pendingWirelessViewOnly
                            pendingWirelessViewOnly = null
                            if (preferViewOnly == true) {
                                activeSession.viewOnlyOverride = true
                                updateViewingMode(activeSession)
                                showBanner("无线副屏已连接 · 仅观看模式（工具栏可随时切回触控）")
                            } else {
                                changeTouchMode(TouchMode.DIRECT)
                                syncTouchModeUi()
                                showBanner("无线副屏已连接 · 可直接在副屏触控操作")
                            }
                        } else if (state.optBoolean("superScreen", false)) {
                            showBanner("超级屏已开启")
                        }
                    }
                },
                onCursorEnabled = { enabled -> if (isOwner()) setCursorEnabled(enabled) },
                onCursorPosition = { position ->
                    if (isOwner()) {
                        if (position != null) centerCursorAfterDisplaySwitch = false
                        cursorPredictor.onHostPosition(position, SystemClock.uptimeMillis())
                        refreshCursor()
                    }
                },
                onCursorOffScreen = { shape, bitmapId ->
                    if (isOwner()) {
                        cursorPredictor.onHostOffScreen(shape, bitmapId)
                        val active = attempt
                        if (centerCursorAfterDisplaySwitch && active != null && active.canInput() && mouseLockSession == null) {
                            centerCursorAfterDisplaySwitch = false
                            if (touchEngine.mode == TouchMode.TOUCHPAD) {
                                pendingTouchpadCenter = TouchpadCenter.SYNC_HOST
                            } else if (active.sendInput(point("move", 0.5f to 0.5f))) {
                                predictCursorAbsolute(0.5f, 0.5f)
                            }
                        } else if (touchEngine.mode == TouchMode.TOUCHPAD &&
                            cursorPredictor.displayPosition(true, SystemClock.uptimeMillis()) == null &&
                            pendingTouchpadCenter == null) {
                            pendingTouchpadCenter = TouchpadCenter.LOCAL
                        }
                        refreshCursor()
                    }
                },
                onCursorBitmap = { packet ->
                    if (isOwner()) {
                        if (packet == null) remoteCursor.clearBitmaps() else remoteCursor.putBitmap(packet)
                    }
                },
                onSecureDesktopState = { locked ->
                    if (session === attempt) {
                        val signIn = session?.canSignInToWindows() == true
                        drawerWindowsSignIn?.visibility = if (signIn) View.VISIBLE else View.GONE
                        showBanner(
                            if (signIn) "Windows 已锁定，可在「安全」中一键解锁"
                            else if (locked) "Windows 已锁定，等待解锁后恢复桌面"
                            else "被控电脑已解除锁屏，恢复桌面控制"
                        )
                        hdrPlaybackStatus = if (locked) "Windows 已锁定，解锁后恢复 HDR" else null
                        refreshHdrPresentation()
                    }
                },
                onAuthorizationRevoked = {
                    if (isOwner()) {
                        forgetPeer(sessionOrigin, peer, fileOnly)
                        if (!fileOnly) fileAttempt?.takeIf { it.connectsTo(sessionOrigin, peer) }
                            ?.close(notifyPeer = false, reason = "被控设备已撤销授权")
                    }
                },
                hdrSurface = if (fileOnly || tcpOnly || requireAndroidShare) null else hdrViewerSurface,
                hdrDecoderName = ::sessionHdrDecoder,
                onHdrStatus = {
                    if (session === attempt) {
                        hdrPlaybackStatus = it
                        refreshHdrPresentation()
                        showQuality()
                    }
                },
                preparedOffer = prepared,
                retryWithoutLogin = {
                    if (!destroying && foreground && attempt == null && signaling.ready && activeOrigin == sessionOrigin &&
                        identity.quickPermissions(sessionOrigin, peer) != null) {
                        discardDesktopOffer()
                        begin(peer, null, permissions, quickConnect = true, peerName = peerName, viewingConnection = viewingConnection)
                    }
                },
                allowRelayFallback = preferences.getBoolean("relay_fallback", false),
            )
            if (fileOnly) {
                fileAttempt = session
            } else {
                session.updatePhysicalKeyMap(identity.savedPhysicalKeyMap(activeOrigin, peer))
                attempt = session
                session.viewOnlyOverride = recovery?.viewOnly == true
            }
            updateSessionBackCallback()
            session.start()
        } catch (_: Exception) {
            secret?.fill(0)
            val message = if (fileOnly) "无法打开文件传输会话" else "无法打开 WebRTC 会话"
            if (session != null) session.close(reason = message)
            else {
                prepared?.discard()
                if (fileOnly) endedFileSession(null, message) else ended(message)
            }
        }
    }

    private fun observeFirstVideoSwap(): Boolean = runCatching {
        // The bundled SurfaceViewRenderer does not expose EglRenderer's post-swap listener.
        val field = SurfaceViewRenderer::class.java.getDeclaredField("eglRenderer").apply { isAccessible = true }
        val eglRenderer = field.get(renderer) as org.webrtc.EglRenderer
        // The listener runs after swapBuffers, on the EGL render thread.
        eglRenderer.addRenderListener {
            presentedFrameRate?.onFrame(SystemClock.elapsedRealtime())
            val generation = awaitingFirstSwap.getAndSet(-1)
            if (generation >= 0) main.post {
                if (generation == viewerGeneration && inSession && !wantsHdrOutput()) {
                    connectingOverlay.visibility = View.GONE
                }
            }
        }
        true
    }.getOrDefault(false)

    private fun showDesktopSession(peer: String, viewOnly: Boolean, lowLatency: Boolean, requireAndroidShare: Boolean) {
        awaitingFirstSwap.set(-1)
        setCursorEnabled(false)
        remoteCursor.hostDisplayScale = 1f
        remoteCursor.hostDisplayHeightPx = 0
        inSession = true
        sessionLandscape = true
        toolbarExpanded = false
        miniHudVisible = false
        privacyEnabled = false
        followLocalAppliedDisplay = null
        lastViewerAnchorNormY = null
        imeBottomInsetPx = 0
        systemBottomInsetPx = 0
        closeGameControls()
        hideQuickTypeBar()
        hideFullKeyboard()
        setAnnotating(false)
        remoteDisplays = emptyList()
        currentDisplayId = ""
        pendingSavedDisplayId = null
        preferredDisplayFallbackTried = false
        centerCursorAfterDisplaySwitch = false
        stickyModifiers.clear()
        frameSize = 0 to 0
        stableVideoViewport.reset()
        mouseButtons.reset()
        requestedQuality = identity.savedQuality(activeOrigin, peer).let {
            if (requireAndroidShare || sessionHdrDecoder() == null) it.copy(hdr = false) else it
        }
        clearPreparedCodec()
        if (!requireAndroidShare && !requestedQuality.hdr && !sessionUsesWirelessDisplay) {
            decoderFactory?.prepareH264()
            main.postDelayed(releasePreparedCodec, 5_000L)
        }
        confirmedQuality = VideoQuality(hdr = requestedQuality.hdr)
        qualityFeedback = null
        hdrPlaybackStatus = null
        nextQualityRequestAt = 0L
        decodedVideo = null
        videoDelivery = null
        hostVideo = null
        iceDiagnostics = null
        separateAudioEnabled = null
        touchEngine.reset()
        touchEngine.fitMode = DisplayFitMode.FIT
        syncTouchModeUi()
        fitButton.text = "适应"
        audioButton.text = if (lowLatency) "声音不可用" else "声音"
        audioButton.isEnabled = !lowLatency
        privacyButton.text = "防窥"
        gameButton.text = "游戏键"
        displayButton.isEnabled = true
        displayButton.text = "切屏"
        displayButton.visibility = View.GONE
        displaySwitchCover.visibility = View.GONE
        connectingOverlay.text = "正在建立直连…"
        connectingOverlay.visibility = View.VISIBLE
        refreshHdrPresentation()
        orientButton.text = "竖屏"
        showViewingTools(viewOnly, canControl = false)
        gameOverlay.visibility = View.GONE
        virtualGamepad.visibility = View.GONE
        virtualGamepadVisible = false
        gamepadButton.text = "虚拟手柄"
        toolbarPanel.visibility = View.GONE
        switchDrawerPage(DrawerPage.MAIN)
        quickTypeBar.visibility = View.GONE
        miniHud.visibility = View.GONE
        floatingBall.text = "≡\n连"
        showQuality()
        syncDrawerTileStyles()
        updateFloatingMouseBarVisibility()
        renderer.clearImage()
        renderer.layoutParams = FrameLayout.LayoutParams(-1, -1, Gravity.CENTER)
        applyViewportTransform()
        lobbyView.visibility = View.GONE
        viewer.visibility = View.VISIBLE
        applySessionDisplayMode()
    }

    private fun sessionVideoSink(generation: Int, cadence: DecodedFrameCadence): VideoSink = object : VideoSink {
        private val firstPresentation = java.util.concurrent.atomic.AtomicBoolean()
        private var width = 0
        private var height = 0
        private var revision = displayFrameRevision
        private var queuedCursorGate: Any? = null
        private var queuedCursorRevision = -1

        override fun onFrame(frame: VideoFrame) {
            if (generation != viewerGeneration) return
            val nextRevision = displayFrameRevision
            val gate = cursorFrameGate
            val nextWidth = frame.rotatedWidth
            val nextHeight = frame.rotatedHeight
            if (observesFirstSwap && nextWidth > 0 && nextHeight > 0 && firstPresentation.compareAndSet(false, true)) {
                awaitingFirstSwap.set(generation)
            }
            cadence.onFrame(SystemClock.elapsedRealtime(), nextRevision, nextWidth, nextHeight)
            renderer.onFrame(frame)
            if (nextWidth != width || nextHeight != height || nextRevision != revision) {
                width = nextWidth
                height = nextHeight
                revision = nextRevision
                main.post {
                    if (generation == viewerGeneration && nextRevision == displayFrameRevision) {
                        frameSize = nextWidth to nextHeight
                        if (!observesFirstSwap && nextWidth > 0 && nextHeight > 0 && connectingOverlay.visibility != View.GONE &&
                            !wantsHdrOutput()) {
                            connectingOverlay.visibility = View.GONE
                        }
                        if (stableVideoViewport.frame(nextWidth, nextHeight, nextRevision)) updateRendererLayout()
                        updateVideoRefreshRate()
                        if (isInPictureInPictureMode) updateMiniWindowParams()
                        attempt?.displayFrameReceived(nextWidth, nextHeight)
                    }
                }
            }
            if (gate != null && (gate !== queuedCursorGate || nextRevision != queuedCursorRevision)) {
                queuedCursorGate = gate
                queuedCursorRevision = nextRevision
                main.post {
                    if (generation == viewerGeneration && nextRevision == displayFrameRevision && gate === cursorFrameGate) {
                        main.removeCallbacks(cursorGateFallback)
                        cursorFrameGate = null
                        refreshCursor()
                    }
                }
            }
        }
    }

    private fun displaysReceived(current: String, list: List<RemoteDisplay>) {
        if (currentDisplayId.isNotEmpty() && currentDisplayId != current) {
            centerCursorAfterDisplaySwitch = true
            closeVirtualTouchpad()
            touchEngine.reset()
            viewerAnnotation.clear(publish = false)
            applyViewportTransform()
        }
        currentDisplayId = current
        remoteDisplays = list
        val activeDisplay = list.firstOrNull { it.id == current }
        remoteCursor.hostDisplayScale = activeDisplay?.scaleFactor ?: 1f
        remoteCursor.hostDisplayHeightPx = activeDisplay?.height ?: 0
        touchEngine.touchpadDisplaySize = activeDisplay?.takeIf { it.width > 0 && it.height > 0 }
            ?.let { it.width to it.height }
        displayButton.visibility = if (list.size >= 2) View.VISIBLE else View.GONE
        refreshDrawerDisplayPage()
        if (!preferredDisplayFallbackTried && !sessionUsesWirelessDisplay && list.size >= 2) {
            preferredDisplayFallbackTried = true
            val peer = activePeerId
            val active = attempt
            val saved = peer?.let { identity.savedPreferredDisplay(activeOrigin, it) }
            if (saved != null && saved != current && list.any { it.id == saved } &&
                active != null && active.switchDisplay(saved)) {
                displayButton.isEnabled = false
                displayButton.text = "切屏中…"
            }
        }
    }

    private fun displaySwitchUpdated(event: DisplaySwitchEvent) {
        when (event) {
            DisplaySwitchEvent.WAITING_FOR_FRAME -> {
                displayFrameRevision++
            }
            DisplaySwitchEvent.COMPLETE, DisplaySwitchEvent.REJECTED -> {
                displaySwitchCover.visibility = View.GONE
                connectingOverlay.visibility = View.GONE
                if (wantsHdrOutput()) refreshHdrPresentation()
                refreshCursor()
                displayButton.isEnabled = true
                displayButton.text = "切屏"
                if (event == DisplaySwitchEvent.REJECTED) {
                    pendingSavedDisplayId = null
                    centerCursorAfterDisplaySwitch = false
                    showBanner("切屏失败，已保留当前显示器")
                } else {
                    val savedTarget = pendingSavedDisplayId
                    pendingSavedDisplayId = null
                    val peer = activePeerId
                    val persisted = savedTarget != null && savedTarget == currentDisplayId &&
                        peer != null && !sessionUsesWirelessDisplay
                    if (persisted) identity.savePreferredDisplay(activeOrigin, peer!!, savedTarget)
                    val active = attempt
                    if (centerCursorAfterDisplaySwitch && active != null && active.canInput() && mouseLockSession == null &&
                        cursorPredictor.displayPosition(false, SystemClock.uptimeMillis()) == null) {
                        centerCursorAfterDisplaySwitch = false
                        if (touchEngine.mode == TouchMode.TOUCHPAD) {
                            pendingTouchpadCenter = TouchpadCenter.SYNC_HOST
                            refreshCursor()
                        } else if (active.sendInput(point("move", 0.5f to 0.5f))) {
                            predictCursorAbsolute(0.5f, 0.5f)
                        }
                    }
                    remoteDisplays.firstOrNull { it.id == currentDisplayId }?.let {
                        showBanner(if (persisted) "已切换到 ${it.label}（已记住为常用屏幕）" else "已切换到 ${it.label}")
                    }
                    refreshDrawerDisplayPage()
                }
            }
            DisplaySwitchEvent.TIMED_OUT -> {
                pendingSavedDisplayId = null
                displaySwitchCover.visibility = View.GONE
                connectingOverlay.visibility = View.GONE
                displayButton.text = "切屏未确认"
                showBanner("切屏未确认，已暂停操控。请重新连接。")
            }
        }
    }

    private fun screenModeUpdated(update: ScreenModeUpdate) {
        val resolution = update.resolution
        val label = resolution?.let { "${it.width}×${it.height}" }.orEmpty()
        when (update.phase) {
            ScreenModePhase.WAITING_FOR_HOST -> {
                clearPointerState()
                gameOverlay.releaseHeldInputs()
                hideQuickTypeBar()
                hideFullKeyboard()
                displayButton.isEnabled = false
                displaySwitchCover.text = "正在调整主屏分辨率至 $label"
                displaySwitchCover.visibility = View.VISIBLE
                refreshCursor()
            }
            ScreenModePhase.WAITING_FOR_FRAME -> {
                if (resolution != null) {
                    touchEngine.reset()
                    touchEngine.touchpadDisplaySize = resolution.width to resolution.height
                    remoteCursor.hostDisplayHeightPx = resolution.height
                    remoteDisplays = remoteDisplays.map { display ->
                        if (display.id == currentDisplayId) display.copy(width = resolution.width, height = resolution.height) else display
                    }
                }
                renderer.clearImage()
                displayFrameRevision++
            }
            ScreenModePhase.COMPLETE, ScreenModePhase.REJECTED -> {
                displaySwitchCover.visibility = View.GONE
                connectingOverlay.visibility = View.GONE
                if (wantsHdrOutput()) refreshHdrPresentation()
                if (update.phase == ScreenModePhase.COMPLETE && touchEngine.mode == TouchMode.TOUCHPAD &&
                    attempt?.canInput() == true) {
                    pendingTouchpadCenter = TouchpadCenter.SYNC_HOST
                }
                refreshCursor()
                displayButton.isEnabled = true
                showBanner(if (update.phase == ScreenModePhase.COMPLETE) "主屏分辨率已调整为 $label" else "电脑未能调整主屏分辨率")
            }
            ScreenModePhase.UNCONFIRMED -> {
                displaySwitchCover.visibility = View.GONE
            connectingOverlay.visibility = View.GONE
                displayButton.isEnabled = false
                showBanner("分辨率未确认，已暂停操控。请重新连接。")
            }
        }
    }

    private fun privacyStateReceived(enabled: Boolean, failed: Boolean, error: String) {
        clearPrivacyPending()
        privacyEnabled = enabled
        privacyButton.text = if (enabled) "关防窥" else "防窥"
        syncDrawerTileStyles()
        if (failed) showBanner(when (error) {
            "driver" -> "请先在被控电脑安装 UU 远程正式版"
            "driver-access" -> "请在被控电脑打开「设置 → 网络 → 授权防窥驱动」"
            "driver-upgrade" -> "请在被控电脑重新授权一次防窥驱动，以更新后台组件"
            "driver-mode" -> "UU 虚拟显示驱动未能创建防窥屏"
            "permission" -> "请在被控电脑设置中允许远程虚拟屏操作"
            "busy" -> "被控电脑显示器正在切换或被占用"
            "topology" -> "Windows 无法将画面切换到虚拟屏"
            "capture" -> "防窥切换未完成，已在原连接恢复本机画面"
            "shortcut" -> "被控电脑的防窥恢复快捷键已被占用"
            else -> "被控电脑未能切换防窥屏"
        })
    }

    private fun hostMacsReceived(macs: List<String>) {
        val peer = activePeerId ?: return
        val first = macs.firstOrNull() ?: return
        identity.saveMac(activeOrigin, peer, first)
    }

    private fun powerResultReceived(action: String, ok: Boolean) {
        if (action == "windows-sign-in" || action == "windows-sign-in-timeout") {
            drawerWindowsSignIn?.visibility = if (attempt?.canSignInToWindows() == true) View.VISIBLE else View.GONE
            showBanner(if (action.endsWith("timeout")) "Windows 未解锁，请重新输入账户密码" else "Windows 登录服务暂时无法处理请求")
            return
        }
        val label = when (action) {
            "lock" -> "锁屏"
            "cad" -> "Ctrl+Alt+Del"
            "restart" -> "重启"
            "shutdown" -> "关机"
            else -> "电源操作"
        }
        showBanner(if (ok) "远端已执行$label" else "远端拒绝执行$label")
    }

    private fun requestWindowsSignIn() {
        val active = attempt ?: return
        val peer = activePeerId ?: return
        val origin = activeOrigin
        if (!active.canSignInToWindows()) return
        fun send(password: String): Boolean {
            if (attempt !== active || !active.sendWindowsSignIn(password)) return false
            drawerWindowsSignIn?.visibility = View.GONE
            showBanner("正在等待 Windows 验证账户密码…")
            return true
        }
        val saved = identity.windowsPassword(origin, peer)
        if (saved != null) {
            send(saved)
            return
        }
        val password = field("Windows 账户密码", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val remember = CheckBox(this).apply { text = "在此设备上记住密码" }
        val content = column(dp(16)).apply { addView(password); addView(remember) }
        val dialog = AlertDialog.Builder(this).setTitle("解锁远端 Windows").setView(content)
            .setNegativeButton("取消", null).setPositiveButton("解锁", null).create()
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog.setOnDismissListener { password.text?.clear() }
        dialog.show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val value = password.text.toString()
            if (!validWindowsPassword(value)) {
                password.error = "请输入有效的 Windows 账户密码"
                return@setOnClickListener
            }
            if (send(value) && remember.isChecked && !identity.saveWindowsPassword(origin, peer, value)) {
                showBanner("解锁请求已发送，密码未保存")
            }
            dialog.dismiss()
        }
    }

    private fun remoteAppResultReceived(result: RemoteAppOutcome) {
        showBanner(when (result) {
            RemoteAppOutcome.STARTED -> "电脑已启动应用"
            RemoteAppOutcome.REJECTED -> "电脑未能启动应用，请检查电脑端的应用设置"
            RemoteAppOutcome.TIMED_OUT -> "等待电脑确认应用启动超时"
        })
    }

    private fun quickLatencyUpdated(text: String) {
        drawerWindowsSignIn?.visibility = if (attempt?.canSignInToWindows() == true) View.VISIBLE else View.GONE
        if (::floatingBall.isInitialized) {
            floatingBall.text = "≡\n$text"
            if (Build.VERSION.SDK_INT >= 30) floatingBall.stateDescription = if (text.endsWith("ms")) "链路往返 $text" else null
        }
        if (::miniHud.isInitialized && miniHudVisible) {
            val latency = if (text.endsWith("ms")) "链路 RTT $text" else text
            val format = if (wantsHdrOutput()) hdrPlaybackStatus else decodedVideo?.substringBefore(" · ")
            val report = listOfNotNull(latency, format, renderFpsLabel()).joinToString(" · ")
            if (miniHud.text.toString() != report) miniHud.text = report
        }
    }

    private fun endedFileSession(session: RemoteSession?, reason: String) {
        if (session != null && fileAttempt !== session) return
        fileAttempt?.let(::closeSessionFileDialogs)
        fileAttempt = null
        updateSessionBackCallback()
        fileWorkspace.visibility = View.GONE
        if (inSession && attempt != null) {
            viewer.visibility = View.VISIBLE
            showBanner(reason)
        } else {
            lobbyView.visibility = View.VISIBLE
            if (attempt == null) window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            status(reason)
            if (signaling.ready) requestDevicePresence()
        }
    }

    private fun ended(reason: String) {
        val wasMiniature = miniWindow.entry != null || isInPictureInPictureMode
        try {
            setCursorEnabled(false)
            clearMouseLock()
            clearMiniWindow()
            moreToolsPicker?.dismiss()
            tcpMappingDialog?.dismiss()
            tcpMappingDialog = null
            if (::tcpSessionButton.isInitialized) tcpSessionButton.visibility = View.GONE
            remoteFileBrowser?.dismiss()
            diagnosticsDialog?.dismiss()
            sessionAudioDialog?.dismiss()
            dismissQualitySettings()
            remoteAppPicker?.dismiss()
            screenModePicker?.dismiss()
            attempt?.let(::closeSessionFileDialogs)
            closeVirtualTouchpad()
            closeGameControls()
            closeVirtualGamepad()
            hideFullKeyboard()
            followLocalAppliedDisplay = null
            setAnnotating(false)
            touchEngine.reset()
            mouseButtons.reset()
            remoteClipboard = null
            remoteDisplays = emptyList()
            clearPrivacyPending()
            privacyEnabled = false
            toolbarExpanded = false
            toolbarPanel.visibility = View.GONE
            if (::floatingMouseBar.isInitialized) floatingMouseBar.visibility = View.GONE
            hideQuickTypeBar()
            transferView.text = ""
            transferView.visibility = View.GONE
            renderer.clearImage()
            renderer.layoutParams = FrameLayout.LayoutParams(-1, -1, Gravity.CENTER)
            applyViewportTransform()
        } finally {
            attempt = null
            activePeerId = null
            inSession = false
            clearPreparedCodec()
            viewerGeneration++
            awaitingFirstSwap.set(-1)
            decodedFrameCadence = null
            presentedFrameRate = null
            main.removeCallbacks(longPressCheck)
            displaySwitchCover.visibility = View.GONE
            connectingOverlay.visibility = View.GONE
            fileWorkspace.visibility = View.GONE
            viewer.visibility = View.GONE
            lobbyView.visibility = View.VISIBLE
            exitImmersiveMode()
            updateSessionBackCallback()
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            status(reason)
            if (signaling.ready) requestDevicePresence()
            if (wasMiniature && isInPictureInPictureMode && !isFinishing) finish()
        }
    }

    private fun showTransferStatus(message: String) {
        if (fileWorkspace.visibility == View.VISIBLE) {
            fileProgressView.text = message
            refreshFolderButton()
            return
        }
        if (!::transferView.isInitialized) return
        if (miniWindow.entry != null) return
        if (message.isBlank()) {
            transferView.text = ""
            transferView.visibility = View.GONE
        } else {
            transferView.text = message
            transferView.visibility = View.VISIBLE
        }
    }

    private fun showBanner(message: String) {
        if (miniWindow.entry != null) return
        showTransferStatus(message)
        main.removeCallbacks(clearBanner)
        main.postDelayed(clearBanner, 3_000)
    }

    private val clearBanner = Runnable {
        if (::transferView.isInitialized && transferView.visibility == View.VISIBLE) {
            val text = transferView.text.toString()
            if (!text.startsWith("正在")) {
                transferView.text = ""
                transferView.visibility = View.GONE
            }
        }
    }

    private fun qualityDialog() {
        val active = attempt ?: return
        val maxCustomBitrate = active.maxCustomBitrateKbps()
        val panel = column(dp(16))
        val tabs = LinearLayout(this)
        panel.addView(tabs)
        val presetsPanel = column()
        val bitratePanel = column()
        panel.addView(presetsPanel)
        panel.addView(bitratePanel)
        val dialog = AlertDialog.Builder(this).setTitle("画质")
            .setView(ScrollView(this).apply { addView(panel) })
            .setNegativeButton("关闭", null).create()

        fun customBitrate() = (requestedQuality.customBitrateKbps.takeIf { it > 0 }
            ?: CustomBitrateScale.initialKbps).coerceAtMost(maxCustomBitrate ?: CustomBitrateScale.initialKbps)

        val presetsTab = button("预设画质") {
            requestQuality(requestedQuality.copy(useCustomBitrate = false))
        }
        val bitrateTab = button("自定义码率") {
            if (maxCustomBitrate != null) {
                requestQuality(requestedQuality.copy(customBitrateKbps = customBitrate(), useCustomBitrate = true))
            }
        }
        tabs.addView(presetsTab, LinearLayout.LayoutParams(0, -2, 1f))
        tabs.addView(bitrateTab, LinearLayout.LayoutParams(0, -2, 1f))

        val presets = listOf(null) + VideoQualityPreset.entries
        val presetButtons = presets.map { preset ->
            RadioButton(this).apply {
                text = preset?.label ?: "自动"
                setOnClickListener {
                    if (requestQuality(requestedQuality.copy(bitrateKbps = 0, useCustomBitrate = false, preset = preset))) {
                        dialog.dismiss()
                    }
                }
                presetsPanel.addView(this)
            }
        }
        val bitrateValue = label("", 16f)
        bitratePanel.addView(bitrateValue)
        val slider = SeekBar(this).apply {
            contentDescription = "码率上限"
            max = maxCustomBitrate?.let(CustomBitrateScale::progress) ?: 0
        }
        bitratePanel.addView(slider, LinearLayout.LayoutParams(-1, dp(48)))
        if (maxCustomBitrate != null) {
            bitratePanel.addView(label("被控端上限 ${maxCustomBitrate / 1000} Mbps", 14f))
            slider.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                private var tracking = false

                override fun onStartTrackingTouch(seekBar: SeekBar) { tracking = true }

                override fun onProgressChanged(seekBar: SeekBar, progress: Int, fromUser: Boolean) {
                    if (!fromUser) return
                    val value = CustomBitrateScale.bitrate(progress, maxCustomBitrate)
                    bitrateValue.text = "${value / 1000} Mbps"
                    if (!tracking) submit(value)
                }

                override fun onStopTrackingTouch(seekBar: SeekBar) {
                    tracking = false
                    submit(CustomBitrateScale.bitrate(seekBar.progress, maxCustomBitrate))
                }

                private fun submit(value: Int) {
                    if (value != requestedQuality.customBitrateKbps) {
                        requestQuality(requestedQuality.copy(customBitrateKbps = value))
                    }
                }
            })
        }
        val advanced = button("分辨率、帧率与色彩") {
            dismissQualitySettings()
            customQualityDialog()
        }
        panel.addView(advanced)
        val feedback = label("", 14f)
        panel.addView(feedback)
        qualitySettingsDialog = dialog
        updateQualitySettings = {
            val custom = maxCustomBitrate != null && requestedQuality.useCustomBitrate
            val ready = canRequestQuality()
            presetsTab.isEnabled = ready && custom
            bitrateTab.isEnabled = ready && maxCustomBitrate != null && !custom
            presetsPanel.visibility = if (custom) View.GONE else View.VISIBLE
            bitratePanel.visibility = if (custom) View.VISIBLE else View.GONE
            advanced.isEnabled = ready
            presetButtons.forEachIndexed { index, row ->
                row.isEnabled = ready && (presets[index] == null || active.supportsQualityPresets())
                row.isChecked = presets[index] == requestedQuality.preset
            }
            slider.isEnabled = ready && custom
            slider.progress = CustomBitrateScale.progress(customBitrate())
            bitrateValue.text = "${customBitrate() / 1000} Mbps"
            feedback.text = qualityFeedback.orEmpty()
            main.removeCallbacks(refreshQualitySettings)
            if (SystemClock.uptimeMillis() < nextQualityRequestAt) main.postAtTime(refreshQualitySettings, nextQualityRequestAt)
        }
        dialog.setOnDismissListener {
            if (qualitySettingsDialog === dialog) {
                qualitySettingsDialog = null
                updateQualitySettings = null
                main.removeCallbacks(refreshQualitySettings)
            }
        }
        updateQualitySettings?.invoke()
        dialog.show()
    }

    private fun dismissQualitySettings() {
        qualitySettingsDialog?.dismiss()
        qualitySettingsDialog = null
        updateQualitySettings = null
        main.removeCallbacks(refreshQualitySettings)
    }

    private fun customQualityDialog(privacy: Boolean = false) {
        if (attempt == null) return
        val panel = column(dp(16))
        val dimensions = VideoQuality.resolutions
        val rates = VideoQuality.frameRates
        val resolution = qualityChoice(
            panel, "分辨率", dimensions.map { if (it.second == 0) "自动" else "${it.second}p" },
            dimensions.indexOf(requestedQuality.width to requestedQuality.height).coerceAtLeast(0)
        )
        val frameRate = qualityChoice(panel, "帧率", rates.map { if (it == 0) "自动" else "$it fps" }, rates.indexOf(requestedQuality.fps).coerceAtLeast(0))
        val chroma444Box = CheckBox(this).apply {
            text = "优先 4:4:4 真彩编码（不支持时自动回落）"
            isChecked = requestedQuality.chroma444
        }
        val hdrBox = CheckBox(this).apply {
            isEnabled = hdrViewerSurface != null && sessionHdrDecoder() != null && attempt?.isAndroidScreenShare() != true
            text = if (isEnabled) "HDR 10-bit" else "HDR 10-bit（当前设备或会话不支持）"
            isChecked = isEnabled && requestedQuality.hdr
        }
        panel.addView(chroma444Box)
        panel.addView(hdrBox)
        val title = if (privacy) "防窥画质" else "分辨率、帧率与色彩"
        val dialog = AlertDialog.Builder(this).setTitle(title).setView(ScrollView(this).apply { addView(panel) }).setNegativeButton("取消", null)
            .setPositiveButton("应用") { _, _ ->
                val (width, height) = dimensions[resolution.selectedItemPosition]
                requestQuality(requestedQuality.copy(
                    width = width, height = height, fps = rates[frameRate.selectedItemPosition],
                    chroma444 = chroma444Box.isChecked, hdr = hdrBox.isChecked,
                ))
            }.create()
        qualitySettingsDialog = dialog
        dialog.setOnDismissListener { if (qualitySettingsDialog === dialog) qualitySettingsDialog = null }
        dialog.show()
    }

    private fun qualityChoice(panel: LinearLayout, title: String, options: List<String>, initial: Int): Spinner {
        panel.addView(label(title, 14f))
        return Spinner(this, Spinner.MODE_DROPDOWN).apply {
            contentDescription = title
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, options)
            setSelection(initial)
            panel.addView(this, LinearLayout.LayoutParams(-1, dp(46)))
        }
    }

    private fun canRequestQuality() = qualityFeedback != "等待被控端" && SystemClock.uptimeMillis() >= nextQualityRequestAt

    private fun requestQuality(quality: VideoQuality): Boolean {
        if (!canRequestQuality()) return false
        val sent = attempt?.setVideoQuality(quality, privacyChanging = privacyPendingMessage != null) == true
        if (!sent) {
            qualityFeedback = "连接尚未就绪"
        } else {
            requestedQuality = quality
            refreshHdrPresentation()
            qualityFeedback = "等待被控端"
            nextQualityRequestAt = SystemClock.uptimeMillis() + 500L
        }
        showQuality()
        updateQualitySettings?.invoke()
        return sent
    }

    private fun restoreQuality() {
        val active = attempt ?: return
        requestedQuality = requestedQuality.forHost(active.maxCustomBitrateKbps())
        if (!active.supportsQualityPresets()) requestedQuality = requestedQuality.copy(preset = null)
        if (qualityFeedback == null && active.startupQualityConfirmed(requestedQuality)) {
            confirmedQuality = requestedQuality
            qualityFeedback = "已恢复记住的画质设置"
            showQuality()
            updateQualitySettings?.invoke()
            updateVideoRefreshRate()
            return
        }
        if (qualityFeedback == null && (requestedQuality.startupRequest() != null || requestedQuality.chroma444 || requestedQuality.hdr)) {
            requestQuality(requestedQuality)
        }
    }

    private fun qualityResult(applied: Boolean, colorNote: String?) {
        if (applied) {
            confirmedQuality = requestedQuality
            activePeerId?.let { peer -> identity.saveQuality(activeOrigin, peer, confirmedQuality) }
        } else {
            requestedQuality = confirmedQuality
            if (requestedQuality.hdr && hdrViewerSurface?.active != true) hdrPlaybackStatus = "被控端未接受 HDR 设置"
        }
        qualityFeedback = when {
            !applied -> "被控端未确认应用"
            !colorNote.isNullOrBlank() -> "被控端已确认 · $colorNote"
            else -> "被控端已确认"
        }
        refreshHdrPresentation()
        showQuality()
        updateQualitySettings?.invoke()
        if (applied) updateVideoRefreshRate()
    }

    private fun wantsHdrOutput() = hdrViewerSurface?.active == true

    private fun refreshHdrPresentation() {
        val hdr = wantsHdrOutput()
        renderer.visibility = if (hdr) View.INVISIBLE else View.VISIBLE
        if (hdr) connectingOverlay.visibility = View.GONE
    }

    private fun updateVideoRefreshRate() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || !::renderer.isInitialized) return
        val hdr = hdrViewerSurface?.takeIf { it.active }
        val surface = (hdr?.view ?: renderer).holder.surface
        if (!surface.isValid) return
        // This is a compositor hint. Do not force an interrupting display-mode switch.
        val fps = if (attempt?.isAndroidScreenShare() == true) 30
            else confirmedQuality.fps.takeIf { it > 0 } ?: 60
        runCatching { surface.setFrameRate(fps.toFloat(), Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE) }
    }

    private fun decodedQuality(value: String?) {
        decodedVideo = value
        refreshQualityText()
    }

    private fun showQuality() {
        refreshQualityText()
        refreshDrawerDisplayPage()
    }

    private fun renderFpsLabel(): String? {
        val now = SystemClock.elapsedRealtime()
        val fps = if (wantsHdrOutput()) attempt?.nativeVideoFps(now) else presentedFrameRate?.framesPerSecond(now)
        return fps?.let { "画面 $it fps" }
    }

    private fun refreshQualityText() {
        val request = "请求 ${requestedQuality.summary()}"
        val hdr = hdrViewerSurface?.active == true
        val current = when {
            hdr -> hdrPlaybackStatus
            requestedQuality.hdr -> if (hdrPlaybackStatus == null) "正在准备 HDR" else "正在显示 SDR"
            else -> decodedVideo?.substringBefore(" · ")?.let { "实际 $it" }
        }
        val text = listOfNotNull(request, current, renderFpsLabel(),
            if (hdr) null else hdrPlaybackStatus ?: qualityFeedback).joinToString(" ｜ ")
        if (qualityView.text.toString() != text) qualityView.text = text
        refreshDiagnostics()
    }

    private fun videoDeliveryUpdated(value: String?) {
        videoDelivery = value
        refreshDiagnostics()
    }

    private fun hostVideoUpdated(value: String?) {
        hostVideo = value
        refreshDiagnostics()
    }

    private fun iceDiagnosticsUpdated(value: String?) {
        iceDiagnostics = value
        refreshDiagnostics()
    }

    private fun audioModeChoices(selected: AudioMode, changed: (AudioMode) -> Unit): RadioGroup = RadioGroup(this).apply {
        orientation = LinearLayout.VERTICAL
        val choices = AudioMode.entries.associateBy { View.generateViewId() }
        for ((id, mode) in choices) {
            addView(RadioButton(this@MainActivity).apply {
                this.id = id
                text = mode.label
            })
        }
        check(choices.entries.first { it.value == selected }.key)
        setOnCheckedChangeListener { _, checkedId -> choices[checkedId]?.let(changed) }
    }

    private fun currentAudioModeLabel(session: RemoteSession): String = when {
        session.lowLatency -> AudioMode.SILENT.label
        !session.separateAudio -> AudioMode.SYNCHRONIZED.label
        separateAudioEnabled == true -> AudioMode.SEPARATE.label
        separateAudioEnabled == false -> "被控端未启用低延迟声音"
        else -> "正在协商低延迟声音"
    }

    private fun sessionAudioPeer(session: RemoteSession): String? = activePeerId?.takeIf { peer ->
        attempt === session && !session.fileOnly && miniWindow.entry == null && !isInPictureInPictureMode &&
            identity.quickPermissions(activeOrigin, peer) != null
    }

    private fun showSessionAudioMode(session: RemoteSession) {
        val peer = sessionAudioPeer(session) ?: return
        val origin = activeOrigin
        val saved = identity.savedAudioMode(origin, peer)
        var selected = saved
        val content = column(dp(16)).apply {
            addView(label("当前连接：${currentAudioModeLabel(session)}", 14f))
            addView(label("保存后，下次从设备列表连接这台电脑时生效。", 13f))
            addView(audioModeChoices(saved) { selected = it })
        }
        sessionAudioDialog?.dismiss()
        val dialog = AlertDialog.Builder(this).setTitle("声音模式")
            .setView(ScrollView(this).apply { addView(content) })
            .setNegativeButton("取消", null)
            .setPositiveButton("保存", null)
            .show()
        sessionAudioDialog = dialog
        dialog.setOnDismissListener { if (sessionAudioDialog === dialog) sessionAudioDialog = null }
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            if (origin != activeOrigin || sessionAudioPeer(session) != peer) {
                dialog.dismiss()
                return@setOnClickListener
            }
            if (selected != saved && !identity.saveAudioMode(origin, peer, selected)) {
                showNotice("无法保存声音模式，请重试")
                return@setOnClickListener
            }
            dialog.dismiss()
            showBanner("已保存 · 下次连接使用${selected.label}")
        }
    }

    private fun diagnosticsText(): String = listOfNotNull(
        sessionStatusView.text.toString(),
        attempt?.let { "连接模式 · 仅 P2P 直连" },
        attempt?.let { "声音模式 · ${currentAudioModeLabel(it)}" },
        qualityView.text.toString(),
        decodedVideo?.let { "解码 · $it" },
        "被控端 · ${hostVideo ?: "等待被控端采样"}",
        videoDelivery?.let { "手机端 · $it" },
        decodedFrameCadence?.summary(SystemClock.elapsedRealtime(), displayFrameRevision),
        decodedFrameCadence?.resolutionSummary(SystemClock.elapsedRealtime(), displayFrameRevision),
        iceDiagnostics?.let { "直连探测 · $it" },
    ).joinToString("\n\n")

    private fun refreshDiagnostics() {
        if (diagnosticsDialog == null) return
        main.removeCallbacks(diagnosticsUpdate)
        main.post(diagnosticsUpdate)
    }

    private fun showDiagnostics() {
        val text = diagnosticsText()
        val builder = AlertDialog.Builder(this).setTitle("连接诊断")
            .setMessage(text).setPositiveButton("关闭", null)
        val session = attempt
        if (session != null && sessionAudioPeer(session) != null) {
            builder.setNeutralButton("声音模式") { _, _ -> showSessionAudioMode(session) }
        }
        diagnosticsDialog = builder.show().also { dialog ->
            displayedDiagnostics = text
            dialog.setOnDismissListener {
                if (diagnosticsDialog === dialog) {
                    diagnosticsDialog = null
                    displayedDiagnostics = null
                    main.removeCallbacks(diagnosticsUpdate)
                }
            }
        }
    }

    private fun showDirectFailure() {
        val report = directFailureReport ?: return
        AlertDialog.Builder(this).setTitle("上次直连诊断").setMessage(report)
            .setPositiveButton("关闭", null)
            .setNeutralButton("复制") { _, _ ->
                getSystemService(ClipboardManager::class.java)
                    .setPrimaryClip(ClipData.newPlainText("直连诊断", report))
            }.show()
    }

    private fun buildRemoteKeyboard() {
        modifierButtons.clear()
        keyboardTabButtons.clear()
        quickTypeBar = column().apply {
            setPadding(dp(6), dp(4), dp(6), dp(5))
            visibility = View.GONE
            isClickable = true
        }

        // Invisible 1dp direct-IME target matching UU ScreenKeyboardIMEFragment InvisibleEditText:
        // zero visual clutter while keeping full Android IME, composing, Enter, and Backspace support.
        quickTypeInput = RemoteImeField(
            this,
            { keyboardPanelVisible() && activeKeyboardTab == KeyboardTab.IME && attempt?.canInput() == true },
            ::sendQuickTypeText,
            { code -> sendPanelKeys(listOf(code), useModifiers = true) },
        ).apply {
            contentDescription = "输入到 Windows"
            inputType = InputType.TYPE_CLASS_TEXT
            setSingleLine(true)
            alpha = 0f
            background = null
            setPadding(0, 0, 0, 0)
            isCursorVisible = false
            setTextColor(Color.TRANSPARENT)
            filters = arrayOf(InputFilter.LengthFilter(8192))
            imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or
                EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            setOnEditorActionListener { _, actionId, event ->
                if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                    if (BaseInputConnection.getComposingSpanStart(editableText) >= 0) return@setOnEditorActionListener false
                    sendPanelKeys(listOf("Enter"), useModifiers = true)
                    true
                } else if (actionId == EditorInfo.IME_NULL && event != null &&
                    (event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER)) {
                    if (BaseInputConnection.getComposingSpanStart(editableText) >= 0) return@setOnEditorActionListener false
                    if (event.action == KeyEvent.ACTION_DOWN) sendPanelKeys(listOf("Enter"), useModifiers = true)
                    true
                } else false
            }
        }

        // Unified UU-style 3-tab header: 输入法 | 快捷键 | 电脑键盘  ...  半透明 | 收起
        val headerRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dp(4))
        }
        headerRow.addView(quickTypeInput, LinearLayout.LayoutParams(dp(1), dp(1)))
        for (tab in KeyboardTab.entries) {
            val tabBtn = toolbarButton(tab.label) { switchKeyboardTab(tab) }.apply {
                textSize = 12f
                setPadding(dp(12), dp(5), dp(12), dp(5))
            }
            keyboardTabButtons[tab] = tabBtn
            headerRow.addView(tabBtn)
        }
        headerRow.addView(View(this), LinearLayout.LayoutParams(0, dp(1), 1f))
        keyboardAlphaButton = toolbarButton("半透明") {
            keyboardTranslucent = !keyboardTranslucent
            refreshKeyboardChrome()
        }.apply {
            textSize = 11f
            setPadding(dp(9), dp(5), dp(9), dp(5))
            visibility = View.GONE
        }
        headerRow.addView(keyboardAlphaButton)
        val closeBtn = toolbarButton("收起", Color.argb(215, 58, 70, 92)) { hideQuickTypeBar() }.apply {
            textSize = 11f
            setPadding(dp(10), dp(5), dp(10), dp(5))
            contentDescription = "收起键盘"
        }
        headerRow.addView(closeBtn)
        quickTypeBar.addView(headerRow)

        fun makeModifierChip(title: String, code: String): Button = toolbarButton(title) {
            if (attempt?.canInput() == true) {
                if (!stickyModifiers.add(code)) stickyModifiers.remove(code)
                refreshModifiers()
            }
        }.apply {
            textSize = 11.5f
            setPadding(dp(9), dp(5), dp(9), dp(5))
            modifierButtons.getOrPut(code) { mutableListOf() }.add(this)
        }

        fun makeQuickKeyChip(title: String, action: () -> Unit): Button = toolbarButton(title, action = action).apply {
            textSize = 11.5f
            setPadding(dp(9), dp(5), dp(9), dp(5))
        }

        // Tab 0 (输入法): single sleek PC-key strip floating directly above the system IME
        val imeStrip = row().apply { gravity = Gravity.CENTER_VERTICAL }
        for ((title, code) in pcModifiers) imeStrip.addView(makeModifierChip(title, code))
        imeStrip.addView(makeQuickKeyChip("Ctrl+C") { sendPanelKeys(listOf("ControlLeft", "KeyC"), useModifiers = false) })
        imeStrip.addView(makeQuickKeyChip("Ctrl+V") { sendPanelKeys(listOf("ControlLeft", "KeyV"), useModifiers = false) })
        imeStrip.addView(makeQuickKeyChip("回车") { sendPanelKeys(listOf("Enter"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("退格") {
            if (quickTypeInput.text.isEmpty()) {
                sendPanelKeys(listOf("Backspace"), useModifiers = true)
            } else {
                quickTypeInput.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL))
                quickTypeInput.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL))
            }
        })
        imeStrip.addView(makeQuickKeyChip("Win 键") { sendPanelKeys(listOf("MetaLeft"), useModifiers = false) })
        imeStrip.addView(makeQuickKeyChip("Esc") { sendPanelKeys(listOf("Escape"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("Tab") { sendPanelKeys(listOf("Tab"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("↑") { sendPanelKeys(listOf("ArrowUp"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("↓") { sendPanelKeys(listOf("ArrowDown"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("←") { sendPanelKeys(listOf("ArrowLeft"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("→") { sendPanelKeys(listOf("ArrowRight"), useModifiers = true) })
        imeStrip.addView(makeQuickKeyChip("Ctrl+Z") { sendPanelKeys(listOf("ControlLeft", "KeyZ"), useModifiers = false) })
        imeStrip.addView(makeQuickKeyChip("Ctrl+A") { sendPanelKeys(listOf("ControlLeft", "KeyA"), useModifiers = false) })
        imeStrip.addView(makeQuickKeyChip("更多键") { switchKeyboardTab(KeyboardTab.SHORTCUTS) })
        imeQuickStripContainer = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            addView(imeStrip)
        }
        quickTypeBar.addView(imeQuickStripContainer)

        // Tab 1 (快捷键): UU ScreenShortcutFragment-style 4-column visual shortcut grid + sticky modifiers
        val shortcutPanel = column().apply { visibility = View.GONE }
        val shortcutModRow = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dp(4))
        }
        for ((title, code) in pcModifiers) shortcutModRow.addView(makeModifierChip(title, code))
        listOf(
            "Tab" to "Tab", "Del" to "Delete", "Home" to "Home", "End" to "End",
            "PgUp" to "PageUp", "PgDn" to "PageDown",
            "←" to "ArrowLeft", "↑" to "ArrowUp", "↓" to "ArrowDown", "→" to "ArrowRight",
        ).forEach { (label, code) ->
            shortcutModRow.addView(makeQuickKeyChip(label) { sendPanelKeys(listOf(code), useModifiers = true) })
        }
        shortcutPanel.addView(HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            addView(shortcutModRow)
        })
        val shortcutGridRows = listOf(
            listOf(
                Triple("复制", "Ctrl+C", listOf("ControlLeft", "KeyC")),
                Triple("粘贴", "Ctrl+V", listOf("ControlLeft", "KeyV")),
                Triple("全选", "Ctrl+A", listOf("ControlLeft", "KeyA")),
                Triple("撤销", "Ctrl+Z", listOf("ControlLeft", "KeyZ")),
            ),
            listOf(
                Triple("剪切", "Ctrl+X", listOf("ControlLeft", "KeyX")),
                Triple("保存", "Ctrl+S", listOf("ControlLeft", "KeyS")),
                Triple("切窗口", "Alt+Tab", listOf("AltLeft", "Tab")),
                Triple("关窗口", "Alt+F4", listOf("AltLeft", "F4")),
            ),
            listOf(
                Triple("显示桌面", "Win+D", listOf("MetaLeft", "KeyD")),
                Triple("任务视图", "Win+Tab", listOf("MetaLeft", "Tab")),
                Triple("任务管理器", "Ctrl+Shift+Esc", listOf("ControlLeft", "ShiftLeft", "Escape")),
                Triple("锁屏", "Win+L", listOf("MetaLeft", "KeyL")),
            ),
            listOf(
                Triple("截屏", "Win+Shift+S", listOf("MetaLeft", "ShiftLeft", "KeyS")),
                Triple("开始菜单", "Win", listOf("MetaLeft")),
                Triple("Esc", "", listOf("Escape")),
                Triple("更多电脑键", "F1-F12…", emptyList()),
            ),
        )
        for (gridRowSpecs in shortcutGridRows) {
            val gridRow = row()
            for ((title, subtitle, keys) in gridRowSpecs) {
                val tileText = if (subtitle.isEmpty()) title else "$title\n$subtitle"
                val tile = Button(this).apply {
                    text = tileText
                    textSize = if (subtitle.isEmpty()) 12f else 10.5f
                    isAllCaps = false
                    setLineSpacing(0f, 1.05f)
                    setTextColor(Color.rgb(240, 246, 255))
                    background = pillDrawable(Color.argb(225, 34, 47, 70), dp(8).toFloat(), Color.argb(120, 96, 126, 172))
                    minHeight = 0
                    minimumHeight = 0
                    minWidth = 0
                    minimumWidth = 0
                    setPadding(dp(4), dp(4), dp(4), dp(4))
                    setOnClickListener {
                        if (keys.isEmpty()) keyboardKeysDialog()
                        else sendPanelKeys(keys, useModifiers = keys.size == 1 && keys[0] != "MetaLeft")
                    }
                }
                gridRow.addView(tile, LinearLayout.LayoutParams(0, dp(42), 1f).apply {
                    setMargins(dp(2), dp(2), dp(2), dp(2))
                })
            }
            shortcutPanel.addView(gridRow, LinearLayout.LayoutParams(-1, -2))
        }
        shortcutsGridContainer = shortcutPanel
        quickTypeBar.addView(shortcutsGridContainer)

        // Tab 2 (电脑键盘): Full PC keyboard embedded inside the same unified panel
        fullKeyboard = FullKeyboardView(
            this,
            sendKey = { code, down ->
                attempt?.takeIf { it.canInput() }
                    ?.sendInput(JSONObject().put("type", "key").put("code", code).put("down", down)) == true
            },
            sendCombo = { codes ->
                attempt?.takeIf { it.canInput() }?.sendKeyCombo(codes) == true
            },
            onClose = ::hideQuickTypeBar,
            embedded = true,
        ).apply { visibility = View.GONE }
        quickTypeBar.addView(fullKeyboard, LinearLayout.LayoutParams(-1, -2))

        viewer.addView(quickTypeBar, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM).apply {
            setMargins(dp(6), 0, dp(6), dp(6))
        })
        refreshKeyboardChrome()
        quickTypeBar.addOnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
            if (top != oldTop || bottom != oldBottom) {
                main.post { updateKeyboardScreenShift() }
            }
        }
        if (Build.VERSION.SDK_INT >= 30) {
            rootContainer.setOnApplyWindowInsetsListener { _, insets ->
                updateKeyboardInsets(insets)
                insets
            }
            rootContainer.setWindowInsetsAnimationCallback(object :
                WindowInsetsAnimation.Callback(WindowInsetsAnimation.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
                override fun onProgress(insets: WindowInsets, runningAnimations: MutableList<WindowInsetsAnimation>): WindowInsets {
                    updateKeyboardInsets(insets)
                    return insets
                }
            })
        }
        viewer.viewTreeObserver.addOnGlobalLayoutListener { updateKeyboardInsets() }
    }

    private fun refreshModifiers() {
        for ((title, code) in pcModifiers) {
            val selected = code in stickyModifiers
            modifierButtons[code]?.forEach { button ->
                button.isSelected = selected
                button.text = if (selected) "[$title]" else title
                button.background = pillDrawable(
                    fill = if (selected) Color.rgb(55, 117, 198) else Color.argb(215, 36, 49, 71),
                    radius = dp(8).toFloat(),
                    stroke = if (selected) Color.WHITE else Color.argb(90, 160, 185, 220),
                )
            }
        }
    }

    private fun sendPanelKeys(keys: List<String>, useModifiers: Boolean) {
        val active = attempt?.takeIf { it.canInput() } ?: return
        if (!sendQuickTypeText()) return
        val combined = if (useModifiers) stickyModifiers.toList() + keys else keys
        stickyModifiers.clear()
        refreshModifiers()
        if (!active.sendKeyCombo(combined)) showBanner("未能发送按键")
    }

    private fun keyboardKeysDialog() {
        if (attempt?.canInput() != true) return
        val keys = listOf(
            "Esc" to "Escape", "Tab" to "Tab", "空格" to "Space", "Del" to "Delete", "Insert" to "Insert",
            "Home" to "Home", "End" to "End", "Page Up" to "PageUp", "Page Down" to "PageDown",
            "←" to "ArrowLeft", "↑" to "ArrowUp", "↓" to "ArrowDown", "→" to "ArrowRight",
        ) + (1..12).map { "F$it" to "F$it" } + ('A'..'Z').map { "$it" to "Key$it" }
        AlertDialog.Builder(this).setTitle("电脑键")
            .setItems(keys.map { it.first }.toTypedArray()) { _, choice ->
                sendPanelKeys(listOf(keys[choice].second), useModifiers = true)
            }.setNegativeButton("取消", null).show()
    }

    private fun remoteAppsDialog(active: RemoteSession) {
        val choices = active.remoteAppChoices().takeIf { active === attempt } ?: return
        if (choices.isEmpty()) {
            showBanner("电脑还没有添加可启动的应用")
            return
        }
        remoteAppPicker?.dismiss()
        val dialog = AlertDialog.Builder(this).setTitle("启动远端应用")
            .setItems(choices.map { it.label }.toTypedArray()) { _, which ->
                if (active !== attempt) return@setItems
                val sent = active.launchRemoteApp(choices[which])
                showBanner(if (sent) "已发送应用启动请求" else "暂时无法启动应用，请稍后再试")
            }
            .setNegativeButton("取消", null)
            .create()
        remoteAppPicker = dialog
        dialog.setOnDismissListener { if (remoteAppPicker === dialog) remoteAppPicker = null }
        dialog.show()
    }

    private fun followLocalPrefKey(origin: String, peer: String) = "follow_local:$origin:$peer"

    private fun isFollowLocalEnabled(origin: String, peer: String): Boolean =
        preferences.getBoolean(followLocalPrefKey(origin, peer), false)

    private fun applyAdaptiveScreenMode(active: RemoteSession, silent: Boolean = false) {
        if (active !== attempt) return
        val catalog = active.remoteScreenModes() ?: return
        val metrics = resources.displayMetrics
        val rawW = viewer.width.takeIf { it > 0 } ?: metrics.widthPixels
        val rawH = viewer.height.takeIf { it > 0 } ?: metrics.heightPixels
        val decoderCap = androidDecoderMaxDimension(Build.BRAND ?: "", Build.MODEL ?: "")
        val scale = if (decoderCap != null && maxOf(rawW, rawH) > decoderCap) {
            decoderCap.toFloat() / maxOf(rawW, rawH).toFloat()
        } else 1f
        val targetW = (rawW * scale).roundToInt().coerceAtLeast(1)
        val targetH = (rawH * scale).roundToInt().coerceAtLeast(1)
        val best = catalog.bestAdaptiveMode(targetW, targetH)
        if (best == null) {
            if (!silent) showBanner("未找到可匹配的远端分辨率")
            return
        }
        if (best == catalog.current) {
            if (!silent) showBanner("当前已是最佳匹配分辨率（${best.width}×${best.height}）")
            return
        }
        if (!active.changeScreenMode(best) && !silent) showBanner("暂时无法调整分辨率，请稍后重试")
    }

    private fun screenModesDialog(active: RemoteSession) {
        if (active !== attempt) return
        val catalog = active.remoteScreenModes() ?: return
        val peer = activePeerId
        val followEnabled = peer != null && isFollowLocalEnabled(activeOrigin, peer)
        val entries = mutableListOf<Pair<String, () -> Unit>>(
            "自动匹配本机比例（推荐）" to { applyAdaptiveScreenMode(active, silent = false) },
            (if (followEnabled) "连接时自动匹配分辨率（已开启 · 点击关闭）" else "连接时自动匹配分辨率（已关闭 · 点击开启）") to {
                if (peer != null) {
                    val next = !isFollowLocalEnabled(activeOrigin, peer)
                    preferences.edit().putBoolean(followLocalPrefKey(activeOrigin, peer), next).apply()
                    if (next) {
                        followLocalAppliedDisplay = catalog.display
                        applyAdaptiveScreenMode(active, silent = false)
                    } else {
                        showBanner("已关闭连接时自动匹配分辨率")
                    }
                }
            },
        )
        for (mode in catalog.modes) {
            val current = if (mode == catalog.current) " · 当前" else ""
            val original = if (mode == catalog.original) " · 原分辨率" else ""
            entries.add("${mode.width}×${mode.height}$current$original" to {
                if (mode != catalog.current && !active.changeScreenMode(mode)) showBanner("暂时无法调整分辨率，请稍后重试")
            })
        }
        screenModePicker?.dismiss()
        val dialog = AlertDialog.Builder(this).setTitle("调整主屏分辨率")
            .setItems(entries.map { it.first }.toTypedArray()) { _, choice ->
                if (active === attempt) entries[choice].second()
            }
            .setNegativeButton("取消", null)
            .create()
        screenModePicker = dialog
        dialog.setOnDismissListener { if (screenModePicker === dialog) screenModePicker = null }
        dialog.show()
    }

    private fun quickSystemActionsDialog(active: RemoteSession) {
        if (active !== attempt || !active.canInput()) {
            showBanner("快捷系统操作需要操控权限")
            return
        }
        val items = listOf(
            "打开任务管理器 (Ctrl+Shift+Esc)" to {
                showBanner(if (active.sendKeyCombo(listOf("ControlLeft", "ShiftLeft", "Escape"))) "已发送任务管理器快捷键" else "发送失败")
            },
            "显示桌面 (Win+D)" to {
                showBanner(if (active.sendKeyCombo(listOf("MetaLeft", "KeyD"))) "已发送显示桌面" else "发送失败")
            },
            "多任务视图 / 窗口总览 (Win+Tab)" to {
                showBanner(if (active.sendKeyCombo(listOf("MetaLeft", "Tab"))) "已发送多任务视图" else "发送失败")
            },
            "发送 Ctrl+Alt+Del (安全注意序列)" to {
                showBanner(if (active.sendPowerAction("cad")) "已发送 Ctrl+Alt+Del" else "发送失败")
            },
        )
        AlertDialog.Builder(this).setTitle("快捷系统操作")
            .setItems(items.map { it.first }.toTypedArray()) { _, which ->
                if (active === attempt) items[which].second()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun captureRemoteScreenshot() {
        if (!inSession || !::renderer.isInitialized) {
            showBanner("当前暂无可截取的远程画面")
            return
        }
        val currentVideo = hdrViewerSurface?.takeIf { it.active }?.view ?: renderer
        if (!currentVideo.holder.surface.isValid || currentVideo.width <= 0 || currentVideo.height <= 0) {
            showBanner("画面尚未就绪，请稍后再试")
            return
        }
        val bitmap = runCatching {
            Bitmap.createBitmap(currentVideo.width, currentVideo.height, Bitmap.Config.ARGB_8888)
        }.getOrNull()
        if (bitmap == null) {
            showBanner("截屏失败：内存不足")
            return
        }
        runCatching {
            PixelCopy.request(currentVideo, bitmap, { result ->
                if (result != PixelCopy.SUCCESS) {
                    bitmap.recycle()
                    showBanner("截屏失败，请稍后重试")
                    return@request
                }
                background.execute {
                    val savedName = saveScreenshotBitmap(bitmap)
                    bitmap.recycle()
                    main.post {
                        showBanner(if (savedName != null) "已保存远端截屏：$savedName" else "保存截屏失败")
                    }
                }
            }, main)
        }.onFailure {
            bitmap.recycle()
            showBanner("当前系统无法截取远程画面")
        }
    }

    private fun saveScreenshotBitmap(bitmap: Bitmap): String? = runCatching {
        val filename = "own-remote-${System.currentTimeMillis()}.png"
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, filename)
                put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/OwnRemote")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: return@runCatching null
            contentResolver.openOutputStream(uri)?.use { out ->
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) return@runCatching null
            } ?: return@runCatching null
            values.clear()
            values.put(MediaStore.Images.Media.IS_PENDING, 0)
            contentResolver.update(uri, values, null, null)
            "Pictures/OwnRemote/$filename"
        } else {
            val dir = getExternalFilesDir(Environment.DIRECTORY_PICTURES) ?: filesDir
            val file = java.io.File(dir, filename)
            file.outputStream().use { out ->
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) return@runCatching null
            }
            file.name
        }
    }.getOrNull()

    private fun virtualDisplayDialog(active: RemoteSession) {
        if (active !== attempt) return
        active.queryVirtualDisplays()
        val state = active.virtualDisplayStateSnapshot()
        val superActive = state?.optBoolean("superScreen", false) == true
        val wirelessActive = state?.optBoolean("wirelessDisplay", false) == true
        val actions = mutableListOf<Pair<String, () -> Unit>>(
            "新建虚拟屏 (1920×1080 @ 60Hz)" to {
                showBanner(if (active.createVirtualDisplay(1920, 1080, 60)) "已请求创建 1080p 虚拟屏" else "发送请求失败")
            },
            "新建虚拟屏 (2560×1440 @ 120Hz)" to {
                showBanner(if (active.createVirtualDisplay(2560, 1440, 120)) "已请求创建 2K 120Hz 虚拟屏" else "发送请求失败")
            },
        )
        if (superActive) {
            actions.add("退出超级屏（恢复物理显示器）" to {
                showBanner(if (active.exitSuperScreen()) "已请求退出超级屏" else "发送请求失败")
            })
        } else {
            actions.add("开启超级屏 (2K 120Hz · 接管物理屏)" to {
                showBanner(if (active.enterSuperScreen(2560, 1440, 120, takeover = true)) "已请求开启超级屏" else "发送请求失败")
            })
            actions.add("开启超级屏 (4K 60Hz · 接管物理屏)" to {
                showBanner(if (active.enterSuperScreen(3840, 2160, 60, takeover = true)) "已请求开启 4K 超级屏" else "发送请求失败")
            })
        }
        if (wirelessActive) {
            actions.add("退出无线副屏" to {
                showBanner(if (active.exitWirelessDisplay()) "已请求退出无线副屏" else "发送请求失败")
            })
        } else {
            actions.add("配置并开启 Windows 无线扩展副屏…" to {
                wirelessDisplaySettingsDialog { w, h, hz, viewOnly ->
                    if (active === attempt) {
                        pendingWirelessViewOnly = viewOnly
                        showBanner(
                            if (active.enterWirelessDisplay(w, h, hz)) "已请求开启无线副屏（${w}×${h} @ ${hz}Hz）"
                            else "发送请求失败"
                        )
                    }
                }
            })
        }
        val monitors = state?.optJSONArray("monitors")
        if (monitors != null) {
            for (i in 0 until monitors.length()) {
                val m = monitors.optJSONObject(i) ?: continue
                val slot = m.optInt("slot", -1)
                if (slot >= 0) {
                    actions.add("移除虚拟屏 #${slot + 1} (${m.optInt("width")}×${m.optInt("height")})" to {
                        active.removeVirtualDisplay(slot)
                        showBanner("已请求移除虚拟屏 #${slot + 1}")
                    })
                }
            }
        }
        AlertDialog.Builder(this).setTitle("虚拟显示器 / 超级屏 / 无线副屏")
            .setItems(actions.map { it.first }.toTypedArray()) { _, which ->
                if (active === attempt) actions[which].second()
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun supportsMiniWindow(): Boolean = packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)

    private fun canOpenMiniWindow(): Boolean = supportsMiniWindow() && foreground && inSession && !isFinishing &&
        miniWindow.entry == null && documentPicker == 0 && incomingFileDialog == null && incomingFolderDialog == null &&
        clipboardImageDialog == null && remoteFileBrowser == null && !gameOverlay.isEditing &&
        frameSize.first > 0 && frameSize.second > 0 &&
        attempt?.canEnterPictureInPicture() == true

    @Suppress("UnspecifiedRegisterReceiverFlag")
    private fun openMiniWindow() {
        if (!canOpenMiniWindow()) {
            showBanner("小窗需要已连接的远程画面，请稍后再试")
            return
        }
        val active = attempt ?: return
        if (!active.setPictureInPicture(true)) return
        val entry = miniWindow.begin(active.id) ?: return
        clearPointerState()
        setAnnotating(false)
        closeVirtualTouchpad()
        closeGameControls()
        closeVirtualGamepad()
        hideQuickTypeBar()
        hideFullKeyboard()
        remoteAppPicker?.dismiss()
        screenModePicker?.dismiss()
        diagnosticsDialog?.dismiss()
        sessionAudioDialog?.dismiss()
        toolbarExpanded = false
        toolbarPanel.visibility = View.GONE
        floatingBall.visibility = View.GONE
        if (::floatingMouseBar.isInitialized) floatingMouseBar.visibility = View.GONE
        miniHud.visibility = View.GONE
        transferView.visibility = View.GONE
        active.refreshClipboardImages()

        val entered = runCatching {
            val action = "$packageName.PICTURE_IN_PICTURE_ACTION"
            val permission = "$packageName.permission.PICTURE_IN_PICTURE_ACTION"
            val filter = IntentFilter(action)
            if (!miniWindowReceiverRegistered) {
                if (Build.VERSION.SDK_INT >= 33) registerReceiver(miniWindowReceiver, filter, permission, main, RECEIVER_NOT_EXPORTED)
                else registerReceiver(miniWindowReceiver, filter, permission, main)
                miniWindowReceiverRegistered = true
            }
            miniWindowActions = listOf("mute", "disconnect").mapIndexed { index, operation ->
                val intent = Intent(action).setPackage(packageName).putExtra("action", operation).putExtra("token", entry.token)
                PendingIntent.getBroadcast(this, index, intent, PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            }
            enterPictureInPictureMode(miniWindowParams(active))
        }.getOrDefault(false)
        if (entered) {
            miniWindowEntered = true
            updateRendererLayout()
        } else {
            restoreMiniWindow()
            showBanner("无法打开小窗，请检查系统的画中画权限")
        }
    }

    private fun miniWindowParams(active: RemoteSession): PictureInPictureParams {
        val (frameWidth, frameHeight) = viewportFrameSize()
        val (width, height) = miniWindowAspect(frameWidth, frameHeight)
        val mute = if (active.audioMuted) "取消静音" else "静音"
        val icon = if (active.audioMuted) android.R.drawable.ic_lock_silent_mode_off else android.R.drawable.ic_lock_silent_mode
        val actions = buildList {
            if (!active.lowLatency && miniWindowActions.isNotEmpty()) {
                add(RemoteAction(Icon.createWithResource(this@MainActivity, icon), mute, mute, miniWindowActions[0]))
            }
            if (miniWindowActions.size == 2) {
                add(RemoteAction(Icon.createWithResource(this@MainActivity, android.R.drawable.ic_menu_close_clear_cancel),
                    "断开", "断开远控", miniWindowActions[1]))
            }
        }
        return PictureInPictureParams.Builder().setAspectRatio(Rational(width, height)).setActions(actions).build()
    }

    private fun updateMiniWindowParams() {
        val active = attempt ?: return
        if (miniWindow.entry?.session != active.id || !isInPictureInPictureMode) return
        runCatching { setPictureInPictureParams(miniWindowParams(active)) }
    }

    private fun clearMiniWindow(): MiniWindow.Entry? {
        val entry = miniWindow.clear() ?: return null
        miniWindowEntered = false
        miniWindowActions.forEach(PendingIntent::cancel)
        miniWindowActions = emptyList()
        if (miniWindowReceiverRegistered) {
            unregisterReceiver(miniWindowReceiver)
            miniWindowReceiverRegistered = false
        }
        return entry
    }

    private fun restoreMiniWindow() {
        val entry = clearMiniWindow() ?: return
        val active = attempt?.takeIf { it.id == entry.session } ?: return
        active.setPictureInPicture(false)
        active.refreshClipboardImages()
        floatingBall.visibility = View.VISIBLE
        miniHud.visibility = if (miniHudVisible) View.VISIBLE else View.GONE
        updateFloatingMouseBarVisibility()
        applySessionDisplayMode()
        updateRendererLayout()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (preferences.getBoolean(autoMiniWindow, false) && canOpenMiniWindow()) {
            moreToolsPicker?.dismiss()
            openMiniWindow()
        }
    }

    override fun onPictureInPictureModeChanged(inPictureInPicture: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(inPictureInPicture, newConfig)
        if (inPictureInPicture) {
            if (miniWindow.entry != null) miniWindowEntered = true
            updateRendererLayout()
        } else if (foreground) {
            // A dismissed window is stopped; expansion regains focus before input opens.
            if (hasWindowFocus()) restoreMiniWindow()
        }
    }

    private fun moreToolsDialog() {
        val active = attempt ?: return
        val items = mutableListOf<Pair<String, () -> Unit>>()
        if (sessionAudioPeer(active) != null) items.add("声音模式" to { showSessionAudioMode(active) })
        if (active.isHostOutputMuteAvailable()) {
            val muteLabel = if (active.isHostOutputMuted()) "恢复被控电脑声音" else "被控电脑静音"
            items.add(muteLabel to {
                if (active.toggleHostOutputMute()) showBanner("等待被控电脑确认静音设置…")
                else showBanner("暂时无法更改被控电脑静音")
            })
        }
        if (active.tcpMappingState() != null) items.add("TCP 端口映射" to { tcpMappingDialog(active) })
        val sensLabel = when {
            touchEngine.touchpadSensitivity < 0.8f -> "低"
            touchEngine.touchpadSensitivity > 1.25f -> "高"
            else -> "中"
        }
        if (!active.isViewingOnly()) {
            val touchpadTitle = if (virtualTouchpadVisible()) "关闭虚拟触控板" else "虚拟触控板"
            items.add(touchpadTitle to {
                if (virtualTouchpadVisible()) closeVirtualTouchpad() else openVirtualTouchpad(active)
            })
            val followFinger = preferences.getBoolean("touchpad_scroll_follow_finger", false)
            val scrollTitle = if (followFinger) "滚动跟随手指方向（已开启）" else "滚动跟随手指方向"
            items.add(scrollTitle to {
                virtualTouchpad.followFinger = !followFinger
                preferences.edit().putBoolean("touchpad_scroll_follow_finger", !followFinger).apply()
            })
            val rightHoldTitle = if (touchEngine.continuousRightClick) "持续右键拖拽模式（已开启）" else "持续右键拖拽模式（关闭）"
            items.add(rightHoldTitle to {
                val next = !touchEngine.continuousRightClick
                dispatchPointerActions(active, touchEngine.setContinuousRightClick(next))
                showBanner(if (next) "已开启持续右键模式 · 按住滑动可持续旋转视角/右键拖拽" else "已关闭持续右键模式")
            })
            items.add("触控与外接鼠标灵敏度（触控：$sensLabel / 鼠标：${"%.1f".format(touchEngine.capturedMouseSensitivity)}x）" to ::sensitivityDialog)
            items.add("光标大小（${remoteCursor.sizeMode.label}）" to ::cursorSizeDialog)
            items.add("键盘与快捷键" to { showQuickTypeBar() })
            items.add("全功能 PC 键盘（含小键盘 / F1-F12）" to ::showFullKeyboard)
            items.add("快捷系统操作（任务管理器 / 显示桌面 / 多任务）" to { quickSystemActionsDialog(active) })
        }
        items.add("远程截屏（保存当前画面）" to ::captureRemoteScreenshot)
        if (active.canInput()) {
            if (mouseLockSession == null) items.add("锁定外接鼠标" to { requestMouseLock(active) })
            else items.add("解除外接鼠标锁定" to ::release)
        }
        if (supportsMiniWindow()) {
            items.add("小窗模式" to { main.post { openMiniWindow() } })
            val enabled = preferences.getBoolean(autoMiniWindow, false)
            val title = if (enabled) "离开时自动进入小窗（已开启）" else "离开时自动进入小窗"
            items.add(title to {
                val next = !preferences.getBoolean(autoMiniWindow, false)
                preferences.edit().putBoolean(autoMiniWindow, next).apply()
                showBanner(if (next) "已开启离开时自动进入小窗" else "已关闭离开时自动进入小窗")
            })
        }
        if (canUseClipboard()) {
            items.add("发送本机剪贴板到电脑" to ::sendClipboard)
            val title = if (remoteClipboard != null) "复制远端文字（有新内容）" else "复制远端文字"
            items.add(title to ::copyRemoteClipboard)
        }
        if (active.canTransfer()) items.add("发送文件到电脑" to { filePicker(active) })
        if (active.canBrowseFiles()) items.add("浏览远端文件" to { browseRemoteFiles(active) })
        if (fileAttempt != null) {
            items.add("切换到并行独立文件会话" to {
                viewer.visibility = View.GONE
                fileWorkspace.visibility = View.VISIBLE
            })
        } else activePeerId?.takeIf { identity.allowsStandaloneFiles(activeOrigin, it) }?.let { peer ->
            items.add("打开并行独立文件会话" to {
                begin(peer, null, SessionPermissions.filesOnly, quickConnect = true, fileOnly = true, peerName = "并行文件会话")
            })
        }
        items.add("重置画面缩放（当前 ${"%.1f".format(touchEngine.zoom)}x）" to {
            touchEngine.resetZoom()
            applyViewportTransform()
            showBanner("画面缩放已重置为 1.0x")
        })
        val latencyTitle = if (miniHudVisible) "隐藏角落延迟浮窗" else "显示角落延迟浮窗"
        items.add(latencyTitle to {
            miniHudVisible = !miniHudVisible
            miniHud.visibility = if (miniHudVisible) View.VISIBLE else View.GONE
        })
        items.add("连接诊断" to ::showDiagnostics)
        if (active.canSendClipboardImage()) items.add("发送本机剪贴板图片到电脑" to ::sendClipboardImage)
        if (active.canChooseFolder()) items.add("发送文件夹到电脑" to { folderPicker(active) })
        if (active.folderBusy()) items.add("取消文件夹传输" to active::cancelFolder)
        if (active.hasInputPermission() && !active.isViewingOnly()) items.add("实体键盘映射" to {
            activePeerId?.let { physicalKeyboardDialog(activeOrigin, it) }
        })
        if (active.remoteAppChoices() != null) items.add("启动远端应用" to { remoteAppsDialog(active) })
        if (active.remoteScreenModes() != null) items.add("调整主屏分辨率" to { screenModesDialog(active) })
        if (active.canInput()) items.add("虚拟显示器 / 超级屏 / 无线副屏" to { virtualDisplayDialog(active) })
        moreToolsPicker?.dismiss()
        val dialog = AlertDialog.Builder(this).setTitle(if (active.isViewingOnly()) "观看工具" else "会话工具")
            .setItems(items.map { it.first }.toTypedArray()) { _, selected ->
                if (active === attempt) items[selected].second()
            }
            .setNegativeButton("取消", null)
            .create()
        moreToolsPicker = dialog
        dialog.setOnDismissListener { if (moreToolsPicker === dialog) moreToolsPicker = null }
        dialog.show()
    }

    private fun browseRemoteFiles(session: RemoteSession) {
        if (!ownsFileSession(session) || !foreground || !session.canBrowseFiles() || documentPicker != 0 ||
            incomingFileDialog != null || incomingFolderDialog != null || remoteFileBrowser != null) return
        if (inSession) clearPointerState()
        val browser = RemoteFileBrowserDialog(this, session) { remoteFileBrowser = null }
        remoteFileBrowser = browser
        browser.show()
    }

    private fun tcpMappingDialog(session: RemoteSession) {
        if (session !== attempt) return
        val state = session.tcpMappingState()
        if (state == null) {
            showBanner("端口映射通道尚未就绪")
            return
        }
        val content = column(dp(14))
        content.addView(label("活动连接：${state.activeStreams}（本地仅监听 127.0.0.1）", 13f).apply { setTextColor(screenMuted) })
        if (state.entries.isEmpty()) {
            content.addView(label("被控电脑尚未授权任何 TCP 服务端口。", 14f).apply { setPadding(0, dp(8), 0, 0) })
        } else {
            for (entry in state.entries) {
                val listening = state.listeners[entry.id]
                val itemRow = row().apply {
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, dp(6), 0, dp(6))
                }
                val title = if (listening != null) "${entry.name}\n127.0.0.1:$listening" else "${entry.name}\n未开启"
                itemRow.addView(label(title, 14f), LinearLayout.LayoutParams(0, -2, 1f))
                if (listening != null) {
                    itemRow.addView(button("复制") {
                        getSystemService(ClipboardManager::class.java)
                            .setPrimaryClip(ClipData.newPlainText("TCP 映射地址", "127.0.0.1:$listening"))
                        showBanner("已复制 127.0.0.1:$listening")
                    })
                    itemRow.addView(button("停止") {
                        session.stopTcpMappingListener(entry.id)
                    })
                } else {
                    itemRow.addView(button("映射") {
                        val bound = session.startTcpMappingListener(entry.id, 0)
                        if (bound != null) showBanner("已监听 127.0.0.1:$bound")
                        else showBanner("无法绑定本地端口")
                    })
                }
                content.addView(itemRow)
            }
        }
        tcpMappingDialog?.dismiss()
        val builder = AlertDialog.Builder(this).setTitle(if (session.tcpOnly) "独立 TCP 端口映射（无画面）" else "TCP 端口映射")
            .setView(ScrollView(this).apply { addView(content) })
            .setPositiveButton("关闭", null)
        if (session.tcpOnly) builder.setNeutralButton("断开映射会话") { _, _ -> session.close() }
        val dialog = builder.create()
        tcpMappingDialog = dialog
        dialog.setOnDismissListener { if (tcpMappingDialog === dialog) tcpMappingDialog = null }
        dialog.show()
    }

    private fun signalProxyDialog() {
        val current = identity.savedSignalProxy()
        val content = column(dp(16))
        val modes = SignalProxyMode.entries
        val modeSpinner = Spinner(this, Spinner.MODE_DROPDOWN).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, modes.map { it.label })
            setSelection(modes.indexOf(current.mode).coerceAtLeast(0))
        }
        content.addView(label("代理模式", 14f))
        content.addView(modeSpinner)
        val manualBox = column()
        val protocols = listOf("http", "socks5")
        val protocolSpinner = Spinner(this, Spinner.MODE_DROPDOWN).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, listOf("HTTP", "SOCKS5"))
            setSelection(protocols.indexOf(current.protocol).coerceAtLeast(0))
        }
        val hostInput = field("代理地址（域名或 IP）", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI).apply { setText(current.host) }
        val portInput = field("端口（1–65535）", InputType.TYPE_CLASS_NUMBER).apply { if (current.port > 0) setText(current.port.toString()) }
        val userInput = field("用户名（可选）", InputType.TYPE_CLASS_TEXT).apply { setText(current.username) }
        val passInput = field("密码（可选）", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD).apply { setText(current.password) }
        manualBox.addView(label("协议", 13f))
        manualBox.addView(protocolSpinner)
        manualBox.addView(hostInput)
        manualBox.addView(portInput)
        manualBox.addView(userInput)
        manualBox.addView(passInput)
        manualBox.visibility = if (current.mode == SignalProxyMode.MANUAL) View.VISIBLE else View.GONE
        content.addView(manualBox)
        val statusLabel = label("代理用于设备登记与信令。远控使用 UDP 直连或已启用的 TURN 中继。", 12f).apply {
            setTextColor(screenMuted)
            setPadding(0, dp(8), 0, 0)
        }
        content.addView(statusLabel)
        modeSpinner.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: View?, position: Int, id: Long) {
                manualBox.visibility = if (modes[position] == SignalProxyMode.MANUAL) View.VISIBLE else View.GONE
            }
            override fun onNothingSelected(parent: android.widget.AdapterView<*>?) = Unit
        }
        fun buildDraft(): SignalProxyConfig {
            val mode = modes[modeSpinner.selectedItemPosition]
            if (mode != SignalProxyMode.MANUAL) return SignalProxyConfig(mode = mode)
            return SignalProxyConfig(
                mode = mode,
                protocol = protocols[protocolSpinner.selectedItemPosition],
                host = hostInput.text.toString().trim(),
                port = portInput.text.toString().trim().toIntOrNull() ?: 0,
                username = userInput.text.toString(),
                password = passInput.text.toString(),
            )
        }
        val dialog = AlertDialog.Builder(this).setTitle("网络代理")
            .setView(ScrollView(this).apply { addView(content) })
            .setNegativeButton("关闭", null)
            .setNeutralButton("检测", null)
            .setPositiveButton("应用", null)
            .create()
        dialog.show()
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
            val draft = buildDraft()
            if (!draft.valid()) {
                statusLabel.text = "请检查代理协议、地址、端口和认证信息。"
                return@setOnClickListener
            }
            val origin = readOrigin() ?: return@setOnClickListener
            statusLabel.text = "正在检测信令连接…"
            Thread {
                val (ok, route) = SignalProxyRouting.testHealth(origin, draft)
                main.post {
                    statusLabel.text = if (ok) {
                        if (route == "direct") "信令可达（直连）" else "信令可达（已通过 $route 代理）"
                    } else "无法连接信令，请检查代理设置。"
                }
            }.start()
        }
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val draft = buildDraft()
            if (!draft.valid()) {
                statusLabel.text = "请检查代理协议、地址、端口和认证信息。"
                return@setOnClickListener
            }
            if (attempt != null) {
                statusLabel.text = "请先结束远程会话，再修改网络代理。"
                return@setOnClickListener
            }
            identity.saveSignalProxy(draft)
            signaling.updateProxy(draft)
            dialog.dismiss()
            showNotice("网络代理设置已应用")
            if (preferences.getBoolean("registered", false)) connect()
        }
    }

    private fun wirelessDisplaySettingsDialog(onConfirm: (width: Int, height: Int, hz: Int, viewOnly: Boolean) -> Unit) {
        val metrics = resources.displayMetrics
        val nativeW = maxOf(metrics.widthPixels, metrics.heightPixels).coerceIn(1280, 2560) and -2
        val nativeH = minOf(metrics.widthPixels, metrics.heightPixels).coerceIn(720, 1600) and -2
        val resSpecs = listOf(nativeW to nativeH, 1920 to 1080, 2560 to 1440, 2560 to 1600)
        val resLabels = listOf("适配本机屏幕（${nativeW}×${nativeH}）", "1920×1080 (1080p)", "2560×1440 (2K)", "2560×1600 (16:10)")
        val hzValues = listOf(60, 90, 120)
        val content = column(dp(16))
        val resSpinner = Spinner(this, Spinner.MODE_DROPDOWN).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, resLabels)
            setSelection(preferences.getInt("wireless_res_idx", 0).coerceIn(0, resSpecs.lastIndex))
        }
        val hzSpinner = Spinner(this, Spinner.MODE_DROPDOWN).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, hzValues.map { "$it Hz" })
            setSelection(preferences.getInt("wireless_hz_idx", 0).coerceIn(0, hzValues.lastIndex))
        }
        val portraitCheck = CheckBox(this).apply {
            text = "竖屏扩展（默认横屏）"
            isChecked = preferences.getBoolean("wireless_portrait", false)
        }
        val viewOnlyCheck = CheckBox(this).apply {
            text = "默认仅观看扩展屏（防误触，工具栏可随时切回触控）"
            isChecked = preferences.getBoolean("wireless_view_only", true)
        }
        content.addView(label("副屏分辨率", 13f))
        content.addView(resSpinner)
        content.addView(label("副屏刷新率", 13f))
        content.addView(hzSpinner)
        content.addView(portraitCheck)
        content.addView(viewOnlyCheck)
        AlertDialog.Builder(this).setTitle("无线扩展副屏设置")
            .setView(ScrollView(this).apply { addView(content) })
            .setNegativeButton("取消", null)
            .setPositiveButton("开启副屏") { _, _ ->
                val resIdx = resSpinner.selectedItemPosition.coerceIn(0, resSpecs.lastIndex)
                val hzIdx = hzSpinner.selectedItemPosition.coerceIn(0, hzValues.lastIndex)
                val portrait = portraitCheck.isChecked
                val viewOnly = viewOnlyCheck.isChecked
                preferences.edit()
                    .putInt("wireless_res_idx", resIdx)
                    .putInt("wireless_hz_idx", hzIdx)
                    .putBoolean("wireless_portrait", portrait)
                    .putBoolean("wireless_view_only", viewOnly)
                    .apply()
                val (baseW, baseH) = resSpecs[resIdx]
                val w = (if (portrait) baseH else baseW) and -2
                val h = (if (portrait) baseW else baseH) and -2
                onConfirm(w, h, hzValues[hzIdx], viewOnly)
            }.show()
    }

    private fun sensitivityDialog() {
        val touchLabels = listOf("低 (0.65x 精细点击)", "偏低 (0.85x)", "中 (1.0x 默认)", "偏高 (1.35x)", "高 (1.75x 快速滑动)")
        val touchValues = floatArrayOf(0.65f, 0.85f, 1.0f, 1.35f, 1.75f)
        val mouseLabels = listOf("低 (0.5x FPS 精瞄)", "偏低 (0.75x)", "中 (1.0x 原速)", "偏高 (1.4x)", "高 (2.0x 快速)")
        val mouseValues = floatArrayOf(0.5f, 0.75f, 1.0f, 1.4f, 2.0f)
        val content = column(dp(16))
        val touchSpinner = Spinner(this, Spinner.MODE_DROPDOWN).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, touchLabels)
            val nearest = touchValues.indices.minByOrNull { kotlin.math.abs(touchValues[it] - touchEngine.touchpadSensitivity) } ?: 2
            setSelection(nearest)
        }
        val mouseSpinner = Spinner(this, Spinner.MODE_DROPDOWN).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, mouseLabels)
            val nearest = mouseValues.indices.minByOrNull { kotlin.math.abs(mouseValues[it] - touchEngine.capturedMouseSensitivity) } ?: 2
            setSelection(nearest)
        }
        content.addView(label("鼠标指针灵敏度", 14f))
        content.addView(touchSpinner)
        content.addView(label("外接锁定鼠标灵敏度（独立设置）", 14f))
        content.addView(mouseSpinner)
        AlertDialog.Builder(this).setTitle("触控与鼠标灵敏度")
            .setView(content)
            .setNegativeButton("取消", null)
            .setPositiveButton("应用") { _, _ ->
                val tVal = touchValues[touchSpinner.selectedItemPosition]
                val mVal = mouseValues[mouseSpinner.selectedItemPosition]
                touchEngine.touchpadSensitivity = tVal
                touchEngine.capturedMouseSensitivity = mVal
                preferences.edit()
                    .putFloat("touchpad_sensitivity", tVal)
                    .putFloat("captured_mouse_sensitivity", mVal)
                    .apply()
                showBanner("已更新灵敏度：触控 ${"%.2f".format(tVal)}x · 外接鼠标 ${"%.2f".format(mVal)}x")
            }
            .show()
    }

    private fun cursorSizeDialog() {
        val modes = CursorSizeMode.entries
        val currentIdx = modes.indexOf(remoteCursor.sizeMode).coerceAtLeast(0)
        AlertDialog.Builder(this).setTitle("远程光标大小")
            .setSingleChoiceItems(modes.map { it.label }.toTypedArray(), currentIdx) { dialog, which ->
                val chosen = modes[which]
                remoteCursor.sizeMode = chosen
                preferences.edit().putString("cursor_size_mode", chosen.prefValue).apply()
                refreshDrawerDynamicState()
                dialog.dismiss()
                showBanner("已切换光标大小：${chosen.label}")
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun canUseClipboard(): Boolean = foreground && inSession && miniWindow.entry == null && documentPicker == 0 &&
        attempt?.canUseClipboard() == true

    private fun sendClipboard() {
        if (!canUseClipboard()) return
        val clipboard = getSystemService(ClipboardManager::class.java)
        val clip = clipboard.primaryClip
        val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).text?.toString() else null
        if (text == null) {
            showBanner("本机剪贴板里没有文本")
            return
        }
        showBanner(if (attempt?.sendClipboard(text) == true) "已发送文本" else "当前会话无法发送这段文本")
    }

    private fun sendClipboardImage() {
        val session = attempt ?: return
        if (!session.canSendClipboardImage()) {
            showBanner("当前会话无法发送剪贴板图片")
            return
        }
        val clipboard = getSystemService(ClipboardManager::class.java)
        val clip = runCatching { clipboard.primaryClip }.getOrNull()
        val image = clip?.takeIf { it.itemCount == 1 && it.description.hasMimeType("image/*") }?.getItemAt(0)?.uri
        if (image == null) {
            showBanner("本机剪贴板里没有可发送的图片")
        } else if (!session.sendClipboardImage(image)) {
            showBanner("当前无法发送剪贴板图片")
        }
    }

    private fun confirmClipboardImage(prompt: ClipboardImagePrompt?) {
        clipboardImageDialog?.dismiss()
        clipboardImageDialog = null
        if (prompt == null) return
        val session = attempt
        if (session == null || !canUseClipboard() || isFinishing || isDestroyed) {
            prompt.answer(false)
            return
        }
        val dialog = AlertDialog.Builder(this).setTitle("接收剪贴板图片")
            .setMessage("电脑发来一张 " + prompt.width + " × " + prompt.height + " 的 PNG 图片。复制后会替换本机剪贴板。")
            .setNegativeButton("拒绝") { _, _ -> prompt.answer(false) }
            .setOnCancelListener { prompt.answer(false) }
            .setPositiveButton("复制到剪贴板") { _, _ ->
                prompt.answer(session === attempt && canUseClipboard())
            }
            .create()
        clipboardImageDialog = dialog
        dialog.setOnDismissListener { if (clipboardImageDialog === dialog) clipboardImageDialog = null }
        dialog.show()
    }

    private fun setClipboardImage(clip: ClipData): Boolean = runCatching {
        getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        showBanner("已复制图片到剪贴板")
    }.isSuccess

    private fun clipboardReceived(value: String) {
        if (!canUseClipboard()) return
        remoteClipboard = value
        runCatching {
            val clip = ClipData.newPlainText("远程文本", value)
            if (Build.VERSION.SDK_INT >= 33) {
                clip.description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
            getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        }
        showBanner("已自动同步电脑剪贴板")
    }

    private fun copyRemoteClipboard() {
        if (!canUseClipboard()) return
        val text = remoteClipboard
        if (text == null) {
            showBanner("暂无远端发来的文本")
            return
        }
        val clip = ClipData.newPlainText("远程文本", text)
        if (Build.VERSION.SDK_INT >= 33) {
            clip.description.extras = PersistableBundle().apply {
                putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
            }
        }
        getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        remoteClipboard = null
        showBanner("已复制远端文本")
    }

    private fun ownsFileSession(session: RemoteSession): Boolean = session === (if (session.fileOnly) fileAttempt else attempt)

    private fun closeSessionFileDialogs(session: RemoteSession) {
        if (incomingFileDialogSession === session) incomingFileDialog?.dismiss()
        if (incomingFolderDialogSession === session) incomingFolderDialog?.dismiss()
        if (documentPickerSession === session) {
            documentPickerSession = null
            incomingOffer = null
            incomingFolderOffer = null
            // Keep the request reserved until Android returns the canceled result.
            finishActivity(documentPicker)
        }
    }

    private fun filePicker(session: RemoteSession) {
        if (!ownsFileSession(session) || !session.canTransfer()) {
            showBanner("当前会话未开放文件传输权限")
            return
        }
        if (!session.canChooseUpload()) {
            showBanner("请等待当前文件发送完毕")
            return
        }
        openDocumentPicker(session, Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }, pickUpload)
    }

    private fun confirmIncoming(session: RemoteSession, offer: FileOffer) {
        if (miniWindow.entry != null || documentPicker != 0 || !session.canTransfer() || offer.browseEpoch != null && !foreground) {
            session.chooseDownload(offer, null)
            return
        }
        // Only one pending offer can be accepted. Replace any stale dialog for a canceled offer.
        incomingFileDialog?.dismiss()
        val dialog = AlertDialog.Builder(this).setTitle("接收文件")
            .setMessage("${offer.name}\n${offer.size} 字节")
            .setNegativeButton("拒绝") { _, _ -> session.chooseDownload(offer, null) }
            .setOnCancelListener { session.chooseDownload(offer, null) }
            .setPositiveButton("选择保存位置") { _, _ ->
                if (!ownsFileSession(session)) return@setPositiveButton
                incomingOffer = offer
                val started = openDocumentPicker(session, Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "application/octet-stream"
                    putExtra(Intent.EXTRA_TITLE, offer.name)
                }, pickDownload)
                if (!started) {
                    incomingOffer = null
                    session.chooseDownload(offer, null)
                }
            }.create()
        incomingFileDialog = dialog
        incomingFileDialogSession = session
        incomingFileDialogOffer = offer
        dialog.setOnDismissListener {
            if (incomingFileDialog === dialog) {
                incomingFileDialog = null
                incomingFileDialogSession = null
                incomingFileDialogOffer = null
            }
        }
        dialog.show()
    }

    private fun cancelIncomingBrowse(offer: FileOffer) {
        if (incomingFileDialogOffer === offer) {
            incomingFileDialog?.dismiss()
            incomingFileDialog = null
            incomingFileDialogOffer = null
        }
        if (incomingOffer === offer && documentPicker == pickDownload) {
            incomingOffer = null
            finishActivity(pickDownload)
        }
    }

    private fun folderPicker(session: RemoteSession) {
        if (documentPicker != 0 || !ownsFileSession(session) || !session.beginFolderChoice()) {
            showBanner("当前无法发送文件夹，请检查传输权限和进行中的任务")
            return
        }
        if (!openDocumentPicker(session, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }, pickFolderUpload)) session.chooseFolder(null)
    }

    private fun confirmIncomingFolder(session: RemoteSession, offer: FolderOffer?) {
        if (offer == null) {
            if (incomingFolderDialogSession === session) incomingFolderDialog?.dismiss()
            if (documentPickerSession === session && documentPicker == pickFolderDownload) {
                incomingFolderOffer = null
                finishActivity(pickFolderDownload)
            }
            return
        }
        if (!foreground || miniWindow.entry != null || documentPicker != 0 || !session.canTransfer()) {
            session.chooseFolderDestination(offer, null)
            return
        }
        incomingFolderDialog?.dismiss()
        incomingFileDialog?.dismiss()
        val dialog = AlertDialog.Builder(this).setTitle("接收文件夹")
            .setMessage("${offer.name}\n${offer.fileIndices.size} 个文件 · ${offer.size} 字节")
            .setNegativeButton("拒绝") { _, _ -> session.chooseFolderDestination(offer, null) }
            .setOnCancelListener { session.chooseFolderDestination(offer, null) }
            .setPositiveButton("选择保存位置") { _, _ ->
                if (!ownsFileSession(session)) return@setPositiveButton
                incomingFolderOffer = offer
                val started = openDocumentPicker(session, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                }, pickFolderDownload)
                if (!started) {
                    incomingFolderOffer = null
                    session.chooseFolderDestination(offer, null)
                }
            }.create()
        incomingFolderDialog = dialog
        incomingFolderDialogSession = session
        dialog.setOnDismissListener {
            if (incomingFolderDialog === dialog) {
                incomingFolderDialog = null
                incomingFolderDialogSession = null
            }
        }
        dialog.show()
    }

    @Suppress("DEPRECATION")
    private fun openDocumentPicker(session: RemoteSession, intent: Intent, request: Int): Boolean {
        if (documentPicker != 0 || !ownsFileSession(session) || !session.canTransfer()) return false
        documentPicker = request
        documentPickerSession = session
        session.refreshClipboardImages()
        if (session.fileOnly) fileAvailability(true)
        return runCatching { startActivityForResult(intent, request) }.isSuccess.also { started ->
            if (!started) {
                documentPicker = 0
                documentPickerSession = null
                session.refreshClipboardImages()
                if (session.fileOnly) fileAvailability(session.canTransfer())
                showBanner("无法打开系统文件选择器")
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == screenShareAudioPermission) androidScreenShare?.onAudioPermissionResult()
    }

    @Deprecated("Activity result callback")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == grantUpdateInstall) {
            val apk = verifiedUpdate
            if (apk != null && packageManager.canRequestPackageInstalls()) launchUpdateInstaller(apk)
            else showNotice("请允许此应用安装更新后重试")
            return
        }
        if (requestCode == screenSharePermission) {
            androidScreenShare?.onProjectionResult(resultCode, data)
            return
        }
        if (documentPicker != requestCode) return
        documentPicker = 0
        val session = documentPickerSession
        documentPickerSession = null
        val offer = incomingOffer
        incomingOffer = null
        val folderOffer = incomingFolderOffer
        incomingFolderOffer = null
        attempt?.refreshClipboardImages()
        fileAttempt?.let { fileAvailability(it.canTransfer()) }
        if (session == null || !ownsFileSession(session)) return
        val result = if (resultCode == RESULT_OK) data else null
        when (requestCode) {
            pickUpload -> if (result != null) session.chooseUploads(sequence {
                val clip = result.clipData
                if (clip != null && clip.itemCount > 0) {
                    for (index in 0 until clip.itemCount) yield(clip.getItemAt(index).uri)
                } else yield(result.data)
            })
            pickDownload -> if (offer != null) session.chooseDownload(offer, result?.data)
            pickFolderUpload -> session.chooseFolder(result?.data)
            pickFolderDownload -> if (folderOffer != null) session.chooseFolderDestination(folderOffer, result?.data)
        }
    }

    private fun dispatchPointerActions(active: RemoteSession, actions: List<PointerAction>) {
        for (action in actions) {
            when (action) {
                is PointerAction.Move -> {
                    if (active.sendInput(point("move", action.x to action.y))) predictCursorAbsolute(action.x, action.y)
                }
                is PointerAction.TouchpadMove -> {
                    cursorPredictor.setTouchpadPosition(action.localX, action.localY)
                    refreshCursor()
                    if (!active.sendTouchPointerPosition(action.x, action.y)) {
                        cursorPredictor.clearPrediction()
                        refreshCursor()
                    }
                }
                is PointerAction.Button -> {
                    if (active.sendInput(
                            point("button", action.x to action.y)
                                .put("button", action.button)
                                .put("down", action.down)
                        )) predictCursorAbsolute(action.x, action.y)
                }
                is PointerAction.RelMove -> active.sendInput(
                    JSONObject().put("type", "trackmove").put("dx", action.dx).put("dy", action.dy)
                )
                is PointerAction.RelButton -> {
                    val target = if (action.down) touchpadCursorCoordinates() else null
                    if (target == null || active.sendInput(point("move", target))) {
                        active.sendInput(JSONObject().put("type", "relbutton").put("button", action.button).put("down", action.down))
                    }
                }
                is PointerAction.Wheel -> active.sendInput(
                    JSONObject().put("type", "wheel")
                        .put("deltaX", action.deltaX.toDouble())
                        .put("deltaY", action.deltaY.toDouble())
                )
                is PointerAction.Touch -> {
                    val contacts = JSONArray()
                    for (c in action.contacts) {
                        contacts.put(
                            JSONObject().put("id", c.id)
                                .put("phase", c.phase)
                                .put("x", c.x.toDouble())
                                .put("y", c.y.toDouble())
                        )
                    }
                    active.sendInput(JSONObject().put("type", "touch").put("contacts", contacts))
                }
            }
        }
    }

    private fun cancelTouchGesture(active: RemoteSession) {
        main.removeCallbacks(longPressCheck)
        dispatchPointerActions(active, touchEngine.onCancel())
    }

    private fun sendMouseButton(active: RemoteSession, event: MotionEvent, button: Int, down: Boolean,
                                relative: Boolean = false): Boolean {
        if (!active.canInput()) return false
        val (fw, fh) = viewportFrameSize()
        val position = if (relative) null else
            touchEngine.screenToNormalized(event.x, event.y, viewer.width, viewer.height, fw, fh, !down)
        if (!relative && position == null && down) return false
        if (down && !mouseButtons.isHeld()) {
            if (virtualTouchpadVisible()) virtualTouchpad.reset()
            cancelTouchGesture(active)
        }
        if (!mouseButtons.update(button, down, event.deviceId)) return false
        val message = if (position == null) JSONObject().put("type", "relbutton") else point("button", position)
        if (active.sendInput(message.put("button", button).put("down", down))) {
            if (position != null) predictCursorAbsolute(position.first, position.second)
            return true
        }
        if (down) mouseButtons.update(button, false, event.deviceId)
        return false
    }

    private fun hasPointerLockDevice(): Boolean = InputDevice.getDeviceIds().any { id ->
        val device = InputDevice.getDevice(id) ?: return@any false
        device.supportsSource(InputDevice.SOURCE_MOUSE) || device.supportsSource(InputDevice.SOURCE_MOUSE_RELATIVE) ||
            device.supportsSource(InputDevice.SOURCE_TOUCHPAD)
    }

    private fun canLockMouse(active: RemoteSession): Boolean = active === attempt && foreground && inSession &&
        viewer.isShown && !gameOverlay.isEditing && active.canInput()

    private fun requestMouseLock(active: RemoteSession) {
        if (!canLockMouse(active) || mouseLockSession != null) return
        if (!hasPointerLockDevice()) {
            showBanner("请先连接外接鼠标或触控板")
            return
        }
        closeVirtualTouchpad()
        mouseLockSession = active
        main.postDelayed(mouseLockTimeout, 1_000L)
        viewer.post { startMouseLock() }
    }

    private fun startMouseLock() {
        val active = mouseLockSession ?: return
        if (mouseLockRequested || !hasWindowFocus()) return
        if (!canLockMouse(active) || !hasPointerLockDevice()) {
            clearMouseLock()
            return
        }
        viewer.isFocusableInTouchMode = true
        mouseLockRequested = true
        if (!viewer.requestFocus()) {
            clearMouseLock()
            showBanner("无法锁定鼠标，请重试")
            return
        }
        viewer.requestPointerCapture()
    }

    private fun mouseCaptureChanged(view: View, captured: Boolean) {
        val active = mouseLockSession
        if (!captured) {
            if (active != null && mouseLockRequested) release()
            return
        }
        if (active == null || !mouseLockRequested || !hasWindowFocus() || !canLockMouse(active)) {
            if (active == null) view.releasePointerCapture() else release()
            return
        }
        main.removeCallbacks(mouseLockTimeout)
        if (Build.VERSION.SDK_INT >= 33 && mouseLockBackCallback == null) {
            mouseLockBackCallback = OnBackInvokedCallback { release() }.also {
                onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_OVERLAY, it)
            }
        }
        showBanner("外接鼠标已锁定，按 Esc 或返回解除")
    }

    private fun clearMouseLock() {
        if (mouseLockSession == null) return
        val requested = mouseLockRequested
        mouseLockSession = null
        mouseLockRequested = false
        main.removeCallbacks(mouseLockTimeout)
        capturedRemainderX = 0.0
        capturedRemainderY = 0.0
        if (Build.VERSION.SDK_INT >= 33) {
            mouseLockBackCallback?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
            mouseLockBackCallback = null
        }
        if (requested) {
            viewer.releasePointerCapture()
            viewer.isFocusableInTouchMode = false
            viewer.isFocusable = false
        }
    }

    private fun capturedMouse(view: View, event: MotionEvent): Boolean {
        val active = mouseLockSession ?: return true
        if (!view.hasPointerCapture() || !canLockMouse(active) || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            release()
            return true
        }
        val relativeMouse = event.isFromSource(InputDevice.SOURCE_MOUSE_RELATIVE) &&
            event.pointerCount > 0 && event.getToolType(0) == MotionEvent.TOOL_TYPE_MOUSE
        if (!relativeMouse && event.source != InputDevice.SOURCE_TOUCHPAD) return true

        when (event.actionMasked) {
            MotionEvent.ACTION_MOVE, MotionEvent.ACTION_HOVER_MOVE -> {
                val x = motionDelta(event, if (relativeMouse) MotionEvent.AXIS_X else MotionEvent.AXIS_RELATIVE_X)
                val y = motionDelta(event, if (relativeMouse) MotionEvent.AXIS_Y else MotionEvent.AXIS_RELATIVE_Y)
                if (x.isFinite() && y.isFinite()) {
                    val gain = touchEngine.capturedMouseSensitivity.toDouble()
                    capturedRemainderX += x * gain
                    capturedRemainderY += y * gain
                    val dx = capturedRemainderX.roundToInt()
                    val dy = capturedRemainderY.roundToInt()
                    capturedRemainderX -= dx
                    capturedRemainderY -= dy
                    if (dx != 0 || dy != 0) {
                        if (active.sendInput(JSONObject().put("type", "relmove").put("dx", dx).put("dy", dy))) {
                            endCursorPrediction()
                        }
                    }
                }
            }
            MotionEvent.ACTION_DOWN -> if (event.buttonState == 0 || event.buttonState and MotionEvent.BUTTON_PRIMARY != 0) {
                sendMouseButton(active, event, 0, down = true, relative = true)
            }
            MotionEvent.ACTION_UP -> sendMouseButton(active, event, 0, down = false, relative = true)
            MotionEvent.ACTION_BUTTON_PRESS, MotionEvent.ACTION_BUTTON_RELEASE -> {
                mouseButtonIndex(event.actionButton)?.let {
                    sendMouseButton(active, event, it, down = event.actionMasked == MotionEvent.ACTION_BUTTON_PRESS, relative = true)
                }
            }
            MotionEvent.ACTION_SCROLL -> active.sendInput(wheelMotion(event))
        }
        return true
    }

    private fun motionDelta(event: MotionEvent, axis: Int): Double {
        var delta = event.getAxisValue(axis).toDouble()
        for (index in 0 until event.historySize) delta += event.getHistoricalAxisValue(axis, index)
        return delta
    }

    private fun mouseButtonIndex(button: Int): Int? = when (button) {
        MotionEvent.BUTTON_PRIMARY -> 0
        MotionEvent.BUTTON_SECONDARY -> 2
        MotionEvent.BUTTON_TERTIARY -> 1
        else -> null
    }

    private fun wheelMotion(event: MotionEvent): JSONObject = JSONObject().put("type", "wheel")
        .put("deltaX", -event.getAxisValue(MotionEvent.AXIS_HSCROLL) * 120)
        .put("deltaY", -event.getAxisValue(MotionEvent.AXIS_VSCROLL) * 120)

    private fun touch(view: View, action: MotionEvent): Boolean {
        if (gameOverlay.isEditing) return true
        val active = attempt ?: return false
        if (active.isViewingOnly() && miniWindow.entry == null) return viewingTouch(action)
        if (!active.canInput()) return true
        if (action.actionMasked == MotionEvent.ACTION_DOWN && virtualTouchpadVisible()) virtualTouchpad.cancelInertia()
        val (fw, fh) = viewportFrameSize()
        if (fw <= 0 || fh <= 0 || viewer.width <= 0 || viewer.height <= 0) return false
        if (action.actionMasked == MotionEvent.ACTION_DOWN) view.requestUnbufferedDispatch(action)
        val x = action.x
        val y = action.y

        if (action.isFromSource(InputDevice.SOURCE_MOUSE)) {
            when (action.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    if (action.buttonState == 0 || action.buttonState and MotionEvent.BUTTON_PRIMARY != 0) {
                        sendMouseButton(active, action, 0, down = true)
                    }
                }
                MotionEvent.ACTION_MOVE -> touchEngine.screenToNormalized(x, y, viewer.width, viewer.height, fw, fh, true)
                    ?.let { pos ->
                        if (active.sendInput(point("move", pos))) predictCursorAbsolute(pos.first, pos.second)
                    }
                MotionEvent.ACTION_UP -> sendMouseButton(active, action, 0, down = false)
                MotionEvent.ACTION_CANCEL -> release()
            }
            return true
        }
        if (mouseButtons.isHeld()) return true

        if (touchEngine.mode == TouchMode.NATIVE_TOUCH) {
            if (action.actionMasked == MotionEvent.ACTION_DOWN && toolbarExpanded) toggleToolbar()
            val pointers = (0 until action.pointerCount).map { idx ->
                Triple(action.getPointerId(idx), action.getX(idx), action.getY(idx))
            }
            val actions = touchEngine.onNativeTouch(
                action.actionMasked, action.actionIndex, pointers, viewer.width, viewer.height, fw, fh
            )
            dispatchPointerActions(active, actions)
            return true
        }

        val now = action.eventTime
        when (action.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                finishZoomReset()
                if (toolbarExpanded) toggleToolbar()
                touchEngine.screenToNormalized(x, y, viewer.width, viewer.height, fw, fh, clampAlways = true)
                    ?.let { lastViewerAnchorNormY = it.second }
                val actions = touchEngine.onDown(x, y, now, viewer.width, viewer.height, fw, fh)
                dispatchPointerActions(active, actions)
                main.removeCallbacks(longPressCheck)
                main.postAtTime(longPressCheck, now + touchEngine.longPressDelayMs)
            }
            MotionEvent.ACTION_POINTER_DOWN -> {
                main.removeCallbacks(longPressCheck)
                if (action.pointerCount == 2) {
                    dispatchPointerActions(active, beginTwoFingerGesture(action))
                } else cancelTouchGesture(active)
            }
            MotionEvent.ACTION_MOVE -> {
                if (action.pointerCount >= 2) {
                    dispatchPointerActions(active, twoFingerMove(action, fw, fh))
                } else {
                    // The full-screen pointer uses the newest position in each dispatched event.
                    val panX = touchEngine.panX
                    val panY = touchEngine.panY
                    val actions = touchEngine.onMove(
                        x, y, viewer.width, viewer.height, fw, fh, touchpadCursorCoordinates(), pointerMoveInsets()
                    )
                    dispatchPointerActions(active, actions)
                    if (panX != touchEngine.panX || panY != touchEngine.panY) applyViewportTransform()
                }
            }
            MotionEvent.ACTION_POINTER_UP -> {
                main.removeCallbacks(longPressCheck)
                if (action.pointerCount == 2) {
                    dispatchPointerActions(active, finishTwoFingerGesture(now))
                }
            }
            MotionEvent.ACTION_UP -> {
                main.removeCallbacks(longPressCheck)
                if (touchEngine.mode == TouchMode.TOUCHPAD) {
                    active.finishTouchpadGesture()
                }
                dispatchPointerActions(active, touchEngine.onUp(now))
            }
            MotionEvent.ACTION_CANCEL -> {
                cancelTouchGesture(active)
            }
        }
        return true
    }

    private fun twoFingerMove(event: MotionEvent, frameWidth: Int, frameHeight: Int, allowRemoteScroll: Boolean = true): List<PointerAction> {
        val zoom = touchEngine.zoom
        val panX = touchEngine.panX
        val panY = touchEngine.panY
        val actions = touchEngine.onTwoFingerMove(
            event.getX(0), event.getY(0), event.getX(1), event.getY(1),
            viewer.width, viewer.height, frameWidth, frameHeight, event.eventTime, allowRemoteScroll,
        )
        if (zoom != touchEngine.zoom || panX != touchEngine.panX || panY != touchEngine.panY) applyViewportTransform()
        return actions
    }

    @Suppress("DEPRECATION")
    private fun beginTwoFingerGesture(event: MotionEvent): List<PointerAction> {
        val realSize = Point().also { windowManager.defaultDisplay.getRealSize(it) }
        return touchEngine.onSecondPointerDown(event.getX(0), event.getY(0), event.getX(1), event.getY(1),
            event.eventTime, minOf(realSize.x, realSize.y))
    }

    private fun finishTwoFingerGesture(now: Long): List<PointerAction> {
        val startZoom = touchEngine.zoom
        val startPanX = touchEngine.panX
        val startPanY = touchEngine.panY
        val actions = touchEngine.onTwoFingerUp(now)
        if (startZoom != touchEngine.zoom || startPanX != touchEngine.panX || startPanY != touchEngine.panY) {
            val animator = ValueAnimator.ofFloat(0f, 1f).apply {
                duration = 180
                addUpdateListener {
                    val fraction = it.animatedValue as Float
                    touchEngine.applyZoomReset(startZoom, startPanX, startPanY, fraction)
                    applyViewportTransform()
                    if (fraction >= 1f) zoomResetAnimator = null
                }
            }
            zoomResetAnimator = animator
            animator.start()
        }
        return actions
    }

    private fun finishZoomReset() {
        val animator = zoomResetAnimator ?: return
        zoomResetAnimator = null
        animator.cancel()
        touchEngine.resetZoom()
        applyViewportTransform()
    }

    private fun viewingTouch(event: MotionEvent): Boolean {
        val (fw, fh) = viewportFrameSize()
        if (fw <= 0 || fh <= 0 || viewer.width <= 0 || viewer.height <= 0) return true
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                finishZoomReset()
                if (toolbarExpanded) toggleToolbar()
                if (annotating) viewerAnnotation.start(event.x, event.y)
            }
            MotionEvent.ACTION_POINTER_DOWN -> if (event.pointerCount == 2) {
                viewerAnnotation.finish()
                beginTwoFingerGesture(event)
            } else {
                touchEngine.onCancel()
            }
            MotionEvent.ACTION_MOVE -> if (event.pointerCount >= 2) {
                twoFingerMove(event, fw, fh, allowRemoteScroll = false)
            } else {
                viewerAnnotation.append(event.x, event.y)
            }
            MotionEvent.ACTION_POINTER_UP -> if (event.pointerCount == 2) finishTwoFingerGesture(event.eventTime)
            MotionEvent.ACTION_UP -> {
                viewerAnnotation.append(event.x, event.y, final = true)
                viewerAnnotation.finish()
            }
            MotionEvent.ACTION_CANCEL -> {
                touchEngine.onCancel()
                viewerAnnotation.finish()
            }
        }
        return true
    }

    private fun mouse(view: View, event: MotionEvent): Boolean {
        if (gameOverlay.isEditing) return true
        if (!event.isFromSource(InputDevice.SOURCE_MOUSE)) return false
        val active = attempt ?: return false
        val (fw, fh) = viewportFrameSize()
        val x = event.x
        val y = event.y
        return when (event.actionMasked) {
            MotionEvent.ACTION_HOVER_MOVE -> touchEngine.screenToNormalized(x, y, viewer.width, viewer.height, fw, fh, false)
                ?.let { position ->
                    val sent = if (event.buttonState == 0 && !mouseButtons.isHeld()) active.sendHover(position.first, position.second)
                    else active.sendInput(point("move", position))
                    if (sent) predictCursorAbsolute(position.first, position.second)
                    sent
                } == true
            MotionEvent.ACTION_SCROLL -> {
                val pos = touchEngine.screenToNormalized(x, y, viewer.width, viewer.height, fw, fh, false) ?: return false
                active.sendInput(point("move", pos))
                active.sendInput(wheelMotion(event))
            }
            MotionEvent.ACTION_BUTTON_PRESS, MotionEvent.ACTION_BUTTON_RELEASE -> {
                val button = mouseButtonIndex(event.actionButton) ?: return false
                sendMouseButton(active, event, button, down = event.actionMasked == MotionEvent.ACTION_BUTTON_PRESS)
            }
            else -> false
        }
    }

    private fun point(type: String, point: Pair<Float, Float>) =
        JSONObject().put("type", type).put("x", point.first.toDouble()).put("y", point.second.toDouble())

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_ESCAPE && (mouseLockSession != null || mouseLockEscapeDown)) {
            if (event.action == KeyEvent.ACTION_DOWN) {
                mouseLockEscapeDown = true
                if (mouseLockSession != null) release()
            } else if (event.action == KeyEvent.ACTION_UP) mouseLockEscapeDown = false
            return true
        }
        if (::gameOverlay.isInitialized && gameOverlay.isEditing) return super.dispatchKeyEvent(event)
        val active = attempt ?: return super.dispatchKeyEvent(event)
        if (currentFocus is EditText || !active.canInput()) return super.dispatchKeyEvent(event)
        val code = physicalKeyCode(event.keyCode) ?: return super.dispatchKeyEvent(event)
        if (event.action !in setOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) return super.dispatchKeyEvent(event)
        val remap = event.isFromSource(InputDevice.SOURCE_KEYBOARD) && event.flags and KeyEvent.FLAG_SOFT_KEYBOARD == 0
        val source = PhysicalKeySource(event.deviceId, event.scanCode, event.keyCode)
        return active.sendPhysicalKey(source, code, event.action == KeyEvent.ACTION_DOWN, event.repeatCount > 0, remap) ||
            super.dispatchKeyEvent(event)
    }

    private fun release() {
        clearPointerState()
        if (::gameOverlay.isInitialized) gameOverlay.releaseHeldInputs()
        if (::virtualGamepad.isInitialized && virtualGamepadVisible) {
            virtualGamepad.releaseAll()
            attempt?.releaseGamepad()
        }
        if (::fullKeyboard.isInitialized && fullKeyboardVisible) {
            fullKeyboard.releaseAll()
        }
        if (!::gameOverlay.isInitialized || !gameOverlay.isEditing) attempt?.sendInput(JSONObject().put("type", "release"))
    }

    private fun clearPointerState() {
        finishZoomReset()
        clearMouseLock()
        if (virtualTouchpadVisible()) virtualTouchpad.reset()
        if (::remoteCursor.isInitialized) endCursorPrediction()
        main.removeCallbacks(longPressCheck)
        if (::touchEngine.isInitialized) touchEngine.onCancel()
        if (::viewerAnnotation.isInitialized) viewerAnnotation.finish()
        mouseButtons.reset()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && inSession && !isInPictureInPictureMode) {
            if (miniWindow.entry != null) {
                if (miniWindowEntered) restoreMiniWindow()
            } else enterImmersiveMode()
            startMouseLock()
        }
        if (!hasFocus) {
            mouseLockEscapeDown = false
            if (::quickTypeBar.isInitialized && quickTypeBar.visibility == View.VISIBLE) {
                quickTypeInput.clearComposingText()
            }
            release()
        }
    }

    private fun updateSessionBackCallback() {
        if (Build.VERSION.SDK_INT < 33) return
        val needsCallback = attempt != null || fileAttempt != null ||
            reconnectRequest != null || shortcutTarget != null
        if (needsCallback && sessionBackCallback == null) {
            sessionBackCallback = OnBackInvokedCallback { handleSessionBack() }.also {
                onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it)
            }
        } else if (!needsCallback) {
            sessionBackCallback?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
            sessionBackCallback = null
        }
    }

    private fun handleSessionBack(): Boolean {
        if (mouseLockSession != null) {
            release()
            return true
        }
        if (fileAttempt != null && fileWorkspace.visibility == View.VISIBLE) {
            if (inSession && attempt != null) {
                fileWorkspace.visibility = View.GONE
                viewer.visibility = View.VISIBLE
            } else fileAttempt?.close()
            return true
        }
        if (::gameOverlay.isInitialized && handleGameBack()) return true
        val session = attempt ?: fileAttempt
        when {
            session != null -> session.close()
            shortcutTarget != null -> cancelDeviceShortcut("已取消桌面快捷连接")
            reconnectRequest != null -> cancelReconnect("已取消远程重连")
            else -> return false
        }
        return true
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        if (!handleSessionBack()) super.onBackPressed()
    }

    private fun clearPreparedCodec() {
        main.removeCallbacks(releasePreparedCodec)
        releasePreparedCodec.run()
    }

    override fun onStop() {
        clearPreparedCodec()
        foreground = false
        if (!isFinishing && attempt == null && fileAttempt == null && preparedDesktopOffer?.available() == true) {
            main.postDelayed(releaseIdleLogin, 12_000L)
        } else discardDesktopOffer()
        clearMouseLock()
        mouseLockEscapeDown = false
        androidScreenShare?.backgrounded()
        remoteFileBrowser?.dismiss()
        if (physicalKeyboardListenerRegistered) {
            getSystemService(InputManager::class.java)?.unregisterInputDeviceListener(physicalKeyboardListener)
            physicalKeyboardListenerRegistered = false
        }
        attempt?.refreshClipboardImages()
        stopDefaultNetworkObserver()
        cancelReconnect()
        cancelDeviceShortcut()
        val hadMiniWindow = miniWindow.entry != null
        if (documentPicker == 0) {
            fileAttempt?.close(reason = "应用转入后台，文件传输已结束")
            attempt?.let { session ->
                session.close(reason = when {
                    hadMiniWindow -> "小窗已关闭，远控已结束"
                    session.tcpOnly -> "应用转入后台，独立端口映射已结束"
                    else -> "应用转入后台，远控已结束"
                })
            }
        }
        super.onStop()
    }

    override fun onStart() {
        super.onStart()
        main.removeCallbacks(releaseIdleLogin)
        foreground = true
        getSystemService(InputManager::class.java)?.let {
            it.registerInputDeviceListener(physicalKeyboardListener, main)
            physicalKeyboardListenerRegistered = true
        }
        attempt?.refreshClipboardImages()
        startDefaultNetworkObserver()
        resumeSignaling()
        scheduleDesktopOffer(suggestedDesktopOffer)
        if ((shortcutTarget != null || lastDevicesEvent != null) && signaling.ready) requestDevicePresence()
    }

    override fun onDestroy() {
        destroying = true
        deferredMedia?.getOrNull()?.release()
        deferredMedia = null
        clearPreparedCodec()
        discardDesktopOffer()
        clearMouseLock()
        if (androidScreenShare?.busy() == true) androidScreenShare?.stop("本机退出，屏幕共享已结束")
        androidScreenShare = null
        clearMiniWindow()
        deviceSettingsDialog?.dismiss()
        sessionAudioDialog?.dismiss()
        stopDefaultNetworkObserver()
        cancelReconnect()
        cancelDeviceShortcut()
        fileAttempt?.close()
        attempt?.close()
        main.removeCallbacksAndMessages(null)
        enrollCall?.cancel()
        if (updateBusy) appUpdate.cancel()
        signalStartup.shutdownNow()
        updateExecutor.shutdownNow()
        background.shutdownNow()
        if (::signaling.isInitialized) signaling.shutDown()
        if (::renderer.isInitialized) renderer.release()
        if (::factory.isInitialized) factory.dispose()
        if (::egl.isInitialized) egl.release()
        super.onDestroy()
    }

    private fun readOrigin(): String? = runCatching { parseOrigin(endpoint.text.toString()) }.getOrElse {
        endpoint.error = "请输入 HTTPS 服务器地址"
        null
    }

    private fun status(text: String) {
        if (attempt?.canInput() != true) {
            clearPointerState()
            if (::gameOverlay.isInitialized && gameOverlayVisible) gameOverlay.releaseHeldInputs()
        }
        if (::statusView.isInitialized && statusView.text != text) statusView.text = text
        if (::sessionStatusView.isInitialized && sessionStatusView.text != text) sessionStatusView.text = text
        if (::connectingOverlay.isInitialized && inSession && !wantsHdrOutput() && frameSize.first == 0 &&
            connectingOverlay.visibility == View.VISIBLE) {
            connectingOverlay.text = attempt?.waitingForVideoText() ?: text
        }
        if (::fileWorkspace.isInitialized && fileWorkspace.visibility == View.VISIBLE && fileConnectionView.text != text) {
            fileConnectionView.text = text
        }
        refreshDiagnostics()
    }

    private fun hideKeyboard() {
        (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager)
            .hideSoftInputFromWindow(endpoint.windowToken, 0)
        endpoint.clearFocus()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()
    private fun row() = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
    private fun column(padding: Int = 0) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(padding, padding, padding, padding)
    }

    private fun weighted() = LinearLayout.LayoutParams(0, -2, 1f)
    private fun label(value: String, size: Float) = TextView(this).apply {
        text = value
        textSize = size
        setTextColor(screenForeground)
    }

    private fun button(value: String, action: () -> Unit) = Button(this).apply {
        text = value
        textSize = 13.5f
        isAllCaps = false
        setTextColor(screenForeground)
        background = pillDrawable(cardSurface, dp(10).toFloat(), cardBorder)
        minHeight = dp(40)
        minimumHeight = dp(40)
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(12), dp(8), dp(12), dp(8))
        setOnClickListener { action() }
    }

    private fun primaryButton(value: String, action: () -> Unit) = Button(this).apply {
        text = value
        textSize = 13.5f
        isAllCaps = false
        setTextColor(Color.WHITE)
        background = pillDrawable(brandBlue, dp(10).toFloat(), brandBlue)
        minHeight = dp(40)
        minimumHeight = dp(40)
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(14), dp(8), dp(14), dp(8))
        setOnClickListener { action() }
    }

    private fun compactLightButton(value: String, action: () -> Unit) = Button(this).apply {
        text = value
        textSize = 12f
        isAllCaps = false
        setTextColor(screenForeground)
        background = pillDrawable(cardSurface, dp(18).toFloat(), cardBorder)
        minHeight = dp(34)
        minimumHeight = dp(34)
        minWidth = 0
        minimumWidth = 0
        setPadding(dp(12), dp(5), dp(12), dp(5))
        setOnClickListener { action() }
    }

    private fun syncServerSetupVisibility() {
        if (!::serverSetupCard.isInitialized) return
        val registered = preferences.getBoolean("registered", false)
        val show = !registered || serverSetupExpanded
        serverSetupCard.visibility = if (show) View.VISIBLE else View.GONE
        if (::serverSetupToggleButton.isInitialized) {
            serverSetupToggleButton.text = if (show && registered) "收起设置" else "服务器设置"
            serverSetupToggleButton.visibility = if (registered) View.VISIBLE else View.GONE
        }
    }

    @Suppress("DEPRECATION")
    private fun applyLightSystemBars(light: Boolean) {
        runCatching {
            val decor = window.decorView
            if (Build.VERSION.SDK_INT >= 30) {
                val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                decor.windowInsetsController?.setSystemBarsAppearance(if (light) mask else 0, mask)
            } else {
                val flags = decor.systemUiVisibility
                val lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
                decor.systemUiVisibility = if (light) flags or lightFlags else flags and lightFlags.inv()
            }
        }
    }

    private fun field(value: String, mode: Int) = EditText(this).apply {
        hint = value
        inputType = mode
        setSingleLine(true)
        textSize = 14f
        setTextColor(screenForeground)
        setHintTextColor(screenMuted)
        background = pillDrawable(Color.rgb(247, 249, 252), dp(10).toFloat(), cardBorder)
        setPadding(dp(12), dp(10), dp(12), dp(10))
    }

    private val rootDecor = object {
        fun fitSystemWindows(view: ViewGroup) {
            if (Build.VERSION.SDK_INT >= 35) {
                view.setOnApplyWindowInsetsListener { child, insets ->
                    val edge = insets.getInsets(WindowInsets.Type.systemBars())
                    val margin = dp(16)
                    child.setPadding(margin + edge.left, margin + edge.top, margin + edge.right, margin + edge.bottom)
                    insets
                }
            }
        }
    }

    companion object {
        private const val autoMiniWindow = "auto_mini_window"
        private const val pickUpload = 41
        private const val pickDownload = 42
        private const val pickFolderUpload = 43
        private const val pickFolderDownload = 44
        private const val grantUpdateInstall = 45
        private val screenBackground = Color.rgb(244, 246, 250)
        private val cardSurface = Color.WHITE
        private val cardBorder = Color.rgb(229, 234, 242)
        private val screenForeground = Color.rgb(24, 29, 39)
        private val screenMuted = Color.rgb(118, 128, 145)
        private val brandBlue = Color.rgb(43, 108, 246)
    }
}
