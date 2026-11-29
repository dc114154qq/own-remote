package app.ownremote.client

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.WindowManager
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import org.webrtc.EglBase
import org.webrtc.PeerConnectionFactory

internal const val screenSharePermission = 84
internal const val screenShareAudioPermission = 85

internal class AndroidScreenShare(
    private val activity: Activity,
    private val identity: DeviceIdentity,
    private val signaling: Signaling,
    private val factory: PeerConnectionFactory,
    private val egl: EglBase.Context,
    private val origin: () -> String,
    private val canRespond: () -> Boolean,
    private val changed: (String) -> Unit,
) {
    private data class Target(
        val id: String,
        val label: String,
        val secret: ByteArray?,
        val expires: Long,
    )
    private data class Pending(val offer: AndroidShareOffer, val acceptedProof: String?)

    private val main = Handler(Looper.getMainLooper())
    private val approvals = activity.getSharedPreferences("android-screen-share", Activity.MODE_PRIVATE)
    private var target: Target? = null
    private var pending: Pending? = null
    private var session: AndroidShareSession? = null
    private var approveDialog: AlertDialog? = null
    private var permissionInFlight = false
    private var audioRequested = false
    private var selectedOrigin = ""
    private var queuedCandidates = ArrayList<JSONObject>()
    private val expiry = Runnable { if (session == null) stop("屏幕共享等待已超时") }

    fun busy() = target != null || pending != null || session != null

    fun open(devices: JSONObject?) {
        if (busy()) {
            stop("已停止本机屏幕共享")
            return
        }
        if (!signaling.ready || !canRespond()) {
            changed("请先连接服务器并结束现有会话")
            return
        }
        val list = devices?.optJSONArray("devices")
        val hidden = identity.hiddenDevices(origin())
        val candidates = (0 until minOf(list?.length() ?: 0, 200)).mapNotNull { index ->
            val device = list?.optJSONObject(index) ?: return@mapNotNull null
            val id = device.optString("id")
            val name = device.optString("name").take(64)
            if (id == identity.id || id in hidden || name.isBlank() || !device.optBoolean("online") ||
                !runCatching { fromBase64(id, 32).size == 32 }.getOrDefault(false)) null
            else id to "${name} · ${id.takeLast(8)}"
        }
        if (candidates.isEmpty()) {
            changed("暂无在线的其他自有设备")
            return
        }
        val builder = AlertDialog.Builder(activity).setTitle("选择观看屏幕的自有设备")
            .setItems(candidates.map { it.second }.toTypedArray()) { _, index ->
                val (peer, label) = candidates[index]
                invite(peer, label)
            }
            .setNegativeButton("取消", null)
        if (!Settings.canDrawOverlays(activity)) builder.setNeutralButton("授权本机显示批注") { _, _ ->
            runCatching { activity.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${activity.packageName}"))) }
        }
        builder.show()
    }

    private fun invite(peer: String, label: String) {
        if (busy() || !signaling.ready || !canRespond()) return
        selectedOrigin = origin()
        val remembered = approvals.getBoolean(key(peer), false)
        val secret = if (remembered) null else fromBase64(randomId(16), 16)
        val waiting = Target(peer, label, secret, SystemClock.elapsedRealtime() + 5 * 60_000)
        target = waiting
        main.postDelayed(expiry, 5 * 60_000)
        changed("等待 $label 申请观看")
        val code = secret?.let(::base64)
        val details = if (code == null) "在该设备中选择本机并点击观看。收到申请后，本机会再次确认共享。"
            else "首次连接请在该设备选择「观看手机屏幕」并填写此码。配对码在 5 分钟内有效，只允许所选设备使用。\n\n$code"
        val dialog = AlertDialog.Builder(activity).setTitle("等待自有设备观看")
            .setMessage(details).setNegativeButton("取消等待") { _, _ ->
                if (target === waiting && pending == null) stop("已取消等待")
            }.setPositiveButton("继续等待", null)
            .create()
        approveDialog = dialog
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog.show()
    }

    fun receive(peer: String, envelope: JSONObject): Boolean {
        val id = envelope.optString("session")
        session?.takeIf { it.id == id && it.peer == peer }?.let { active ->
            decodeAndroidShareSignal(identity.id, peer, envelope)?.let { (kind, body) -> active.receive(kind, body) }
            return true
        }
        val waiting = target ?: return false
        if (waiting.id != peer || selectedOrigin != origin()) return false
        val (kind, body) = decodeAndroidShareSignal(identity.id, peer, envelope) ?: return false
        pending?.let { authorized ->
            if (id != authorized.offer.id) {
                if (kind == "offer") closeRoom(peer, id)
                return true
            }
            if (kind == "close") stop("观看设备已取消请求", relay = false)
            else if (kind == "candidate" && queuedCandidates.size < 96) queuedCandidates.add(body)
            return true
        }
        if (kind != "offer") return true
        val offer = readAndroidShareOffer(peer, id, body, System.currentTimeMillis())
        if (offer == null || !canRespond() || SystemClock.elapsedRealtime() >= waiting.expires) {
            closeRoom(peer, id)
            return true
        }
        val secret = waiting.secret
        val incomingProof = offer.proof
        val valid = if (secret == null) {
            incomingProof == null && approvals.getBoolean(key(peer), false)
        } else {
            incomingProof != null && proofsMatch(pairProof(secret, peer, identity.id, id), incomingProof)
        }
        if (!valid) {
            closeRoom(peer, id, if (secret != null && incomingProof == null) "authorization-revoked" else null)
            return true
        }
        pending = Pending(offer, secret?.let { pairProof(it, identity.id, peer, id) })
        secret?.fill(0)
        main.removeCallbacks(expiry)
        main.postDelayed(expiry, 45_000)
        approveDialog?.dismiss()
        approve(waiting.label, offer)
        return true
    }

    private fun approve(label: String, offer: AndroidShareOffer) {
        val list = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val inset = (22 * resources.displayMetrics.density).toInt()
            setPadding(inset, 0, inset, 0)
            addView(TextView(activity).apply { text = "允许 $label 在本次会话观看屏幕？" })
        }
        val shareAudio = CheckBox(activity).apply { text = "同时共享允许捕获的应用声音" }
        if (Build.VERSION.SDK_INT >= 29 && offer.wantsPlaybackAudio) list.addView(shareAudio)
        val dialog = AlertDialog.Builder(activity).setTitle("确认共享本机屏幕").setView(list)
            .setNegativeButton("拒绝") { _, _ -> stop("已拒绝屏幕共享") }
            .setOnCancelListener { stop("已取消屏幕共享") }
            .setPositiveButton("继续") { _, _ ->
                if (pending?.offer !== offer) return@setPositiveButton
                audioRequested = Build.VERSION.SDK_INT >= 29 && offer.wantsPlaybackAudio && shareAudio.isChecked
                if (audioRequested && activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    permissionInFlight = true
                    activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), screenShareAudioPermission)
                } else requestProjection()
            }.create()
        approveDialog = dialog
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog.show()
    }

    fun onAudioPermissionResult() {
        permissionInFlight = false
        audioRequested = audioRequested && activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (pending != null) requestProjection()
    }

    @Suppress("DEPRECATION")
    private fun requestProjection() {
        if (pending == null || !signaling.ready || selectedOrigin != origin()) {
            stop("本机已离开屏幕共享确认")
            return
        }
        val manager = activity.getSystemService(MediaProjectionManager::class.java)
        val intent = if (Build.VERSION.SDK_INT >= 34) manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
            else manager.createScreenCaptureIntent()
        permissionInFlight = true
        if (runCatching { activity.startActivityForResult(intent, screenSharePermission) }.isFailure) stop("无法打开 Android 屏幕共享授权")
    }

    fun onProjectionResult(result: Int, data: Intent?) {
        permissionInFlight = false
        val approved = pending ?: return
        if (result != Activity.RESULT_OK || data == null || !signaling.ready || selectedOrigin != origin()) {
            stop("已取消 Android 屏幕共享授权")
            return
        }
        val offer = approved.offer
        val shareAudio = audioRequested
        val bounds = dimensions()
        val context = activity.applicationContext
        val created = AndroidShareSession(context, signaling, selectedOrigin, offer, factory, egl,
            accepted = { approvals.edit().putBoolean(key(offer.peer), true).apply() },
            changed = changed,
            ended = { reason -> finish(offer.id, reason) },
        )
        session = created
        pending = null
        target?.secret?.fill(0)
        target = null
        main.removeCallbacks(expiry)
        for (candidate in queuedCandidates) created.receive("candidate", candidate)
        queuedCandidates.clear()
        val launched = AndroidScreenShareService.start(context, offer.id,
            { if (session === created) created.start(data, bounds.first, bounds.second, shareAudio, approved.acceptedProof) },
            { if (session === created) created.close("已停止本机屏幕共享") })
        if (!launched) created.close("无法启动 Android 屏幕共享服务")
    }

    fun endedByServer(id: String, revoked: Boolean): Boolean {
        val peer = session?.takeIf { it.id == id }?.peer ?: pending?.offer?.takeIf { it.id == id }?.peer ?: return false
        if (revoked) {
            val saved = approvals.edit().remove(key(peer)).commit()
            stop("信令服务器已撤销观看设备", relay = false)
            if (!saved) changed("无法保存共享授权变更，请重试")
        } else stop("观看设备已断开", relay = false)
        return true
    }

    fun backgrounded() {
        if (session == null && !permissionInFlight && busy()) stop("已离开共享确认，屏幕未共享")
    }

    fun configurationChanged() {
        if (Build.VERSION.SDK_INT >= 34) return
        val (width, height) = dimensions()
        session?.updateSize(width, height)
    }

    fun stop(reason: String, relay: Boolean = true, signalReason: String? = null) {
        val active = session
        if (active != null) {
            active.close(reason, relay, signalReason ?: "android-share-ended")
            return
        }
        pending?.offer?.let { if (relay) closeRoom(it.peer, it.id, signalReason) }
        finish(null, reason)
    }

    private fun finish(id: String?, reason: String) {
        if (id != null) AndroidScreenShareService.stop(activity.applicationContext, id)
        session = null
        pending = null
        target?.secret?.fill(0)
        target = null
        queuedCandidates.clear()
        approveDialog?.dismiss()
        approveDialog = null
        if (permissionInFlight) activity.finishActivity(screenSharePermission)
        permissionInFlight = false
        audioRequested = false
        main.removeCallbacks(expiry)
        changed(reason)
    }

    fun revoke(peer: String) {
        val saved = !approvals.getBoolean(key(peer), false) || approvals.edit().remove(key(peer)).commit()
        if (session?.peer == peer || target?.id == peer) {
            stop("已撤销该设备的屏幕共享授权", signalReason = "authorization-revoked")
        }
        if (!saved) changed("无法保存共享授权变更，请重试")
    }

    private fun key(peer: String) = "${origin()}\n$peer"

    @Suppress("DEPRECATION")
    private fun dimensions(): Pair<Int, Int> {
        val manager = activity.getSystemService(WindowManager::class.java)
        if (Build.VERSION.SDK_INT >= 30) {
            val bounds = manager.maximumWindowMetrics.bounds
            return bounds.width() to bounds.height()
        }
        val metrics = android.util.DisplayMetrics()
        manager.defaultDisplay.getRealMetrics(metrics)
        return metrics.widthPixels to metrics.heightPixels
    }

    private fun closeRoom(peer: String, id: String, reason: String? = null) {
        if (signaling.ready) runCatching {
            signaling.relay(peer, "close", id, JSONObject().put("reason", reason ?: "android-share-unavailable"))
        }
    }
}
