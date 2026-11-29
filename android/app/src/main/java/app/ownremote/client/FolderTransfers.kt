package app.ownremote.client

import android.net.Uri
import android.os.Handler
import android.os.SystemClock
import org.json.JSONObject
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

internal data class FolderMember(val folder: String, val index: Int)
internal class FolderTarget(val parent: Uri, val active: () -> Boolean)

internal class FolderTransfers(
    private val storage: FolderStorage,
    private val main: Handler,
    private val sourceWorker: Executor,
    private val targetWorker: Executor,
    private val available: () -> Boolean,
    private val canStartTransfer: () -> Boolean,
    private val legacyBusy: () -> Boolean,
    private val send: (JSONObject) -> Boolean,
    private val status: (String) -> Unit,
    private val onReady: (Boolean) -> Unit,
    private val prompt: (FolderOffer?) -> Unit,
    private val digest: (Uri, Long, () -> Boolean) -> Pair<String, Long>,
    private val sendMember: (FileOffer, Uri) -> Boolean,
    private val receiveMember: (FileOffer, FolderTarget) -> Unit,
    private val abortMember: (String) -> Unit,
) {
    private class Outgoing(val id: String, val resume: Boolean) {
        val active = AtomicBoolean(true)
        var choosing = true
        var source: FolderSource? = null
        var accepted = false
        var next = 0
    }

    private class Incoming(val offer: FolderOffer, val resume: Boolean) {
        val active = AtomicBoolean(true)
        val memberIds = HashSet<String>()
        var choosing = true
        var directories: Map<List<String>, Uri>? = null
        var next = 0
        var memberId: String? = null
    }

    private var closed = false
    private var peerReady = false
    private var peerResume = false
    private var retrying = false
    private var lastOfferAt = -offerInterval
    private var outgoing: Outgoing? = null
    private var incoming: Incoming? = null
    private val helloRetry = object : Runnable {
        override fun run() {
            if (closed || !available() || peerReady) {
                retrying = false
                return
            }
            send(packet("folder-hello", folderHelloId).put("version", 1).put("resume", true))
            main.postDelayed(this, 1_000L)
        }
    }
    private val timeout = Runnable { abort("文件夹传输等待超时，已校验的文件已保留") }

    fun ready() = !closed && available() && peerReady

    fun busy() = outgoing != null || incoming != null

    fun canChoose() = ready() && canStartTransfer() && !busy() && !legacyBusy()

    fun rejectPendingOffers() {
        if (outgoing?.accepted == false || incoming?.let { it.directories == null } == true) {
            abort("已取消尚未确认的文件夹传输")
        }
    }

    fun refresh() {
        if (closed) return
        if (!available()) {
            stopRetry()
            peerResume = false
            setPeerReady(false)
            abort("文件夹传输中断，已校验的文件已保留", notify = false)
        } else if (!peerReady && !retrying) {
            retrying = true
            helloRetry.run()
        }
    }

    fun beginChoice(): Boolean {
        if (!canChoose()) return false
        outgoing = Outgoing(randomId(16), peerResume)
        armTimeout(consentTimeout)
        onReady(peerReady)
        return true
    }

    fun choose(uri: Uri?) {
        val upload = outgoing?.takeIf { it.choosing } ?: return
        upload.choosing = false
        main.removeCallbacks(timeout)
        if (uri == null || !ready()) {
            abort("已取消选择文件夹", notify = false)
            return
        }
        status("正在准备文件夹并计算文件校验值")
        sourceWorker.execute {
            val result = runCatching { storage.scan(uri, upload.id, upload.active::get) { file, limit ->
                digest(file, limit, upload.active::get)
            } }
            main.post {
                if (outgoing !== upload) return@post
                val source = result.getOrNull()
                val offerJson = source?.offer?.json()?.apply { if (upload.resume) put("resume", true) }
                if (source == null || offerJson == null || !send(offerJson)) {
                    abort("无法准备文件夹，请检查读取权限、名称与大小限制", notify = false)
                } else {
                    upload.source = source
                    armTimeout(consentTimeout)
                    status("等待对方确认接收文件夹 · ${source.offer.name}")
                }
            }
        }
    }

    fun chooseDestination(offer: FolderOffer, uri: Uri?) {
        val receive = incoming?.takeIf { it.offer === offer && it.choosing } ?: return
        receive.choosing = false
        if (uri == null || !ready()) {
            abort("已拒绝接收文件夹")
            return
        }
        targetWorker.execute {
            val result = runCatching {
                val dirs = storage.prepareDestination(uri, offer, receive.active::get, allowExisting = receive.resume)
                val completed = if (receive.resume) {
                    storage.verifiedFolderPrefix(offer, dirs, receive.active::get) { file, limit ->
                        digest(file, limit, receive.active::get)
                    }
                } else 0
                dirs to completed
            }
            main.post {
                if (incoming !== receive) return@post
                val prepared = result.getOrNull()
                val accept = packet("folder-accept", offer.id).apply {
                    if (receive.resume && prepared != null) put("completed", prepared.second)
                }
                if (prepared == null) {
                    abort("无法创建或续传文件夹，请选择有写入权限且没有冲突文件的位置")
                } else if (ready() && send(accept)) {
                    receive.directories = prepared.first
                    receive.next = prepared.second
                    armTimeout()
                    status(if (prepared.second > 0) "正在续传文件夹 · 已跳过 ${prepared.second} 个已校验文件"
                        else "正在接收文件夹 · ${offer.name}")
                } else abort("文件夹传输通道已断开")
            }
        }
    }

    fun handle(event: JSONObject, type: String, id: String, packetBytes: Int) {
        if (type == "folder-hello") {
            if (!available() || closed || id != folderHelloId || event.opt("version") != 1) return
            if (!event.has("ack")) {
                if (!send(packet("folder-hello", folderHelloId).put("version", 1).put("ack", true).put("resume", true))) return
            } else if (event.opt("ack") != true) return
            peerResume = event.opt("resume") == true
            stopRetry()
            setPeerReady(true)
            return
        }
        if (!ready() || !folderIdPattern.matches(id) || id == folderHelloId) return
        when (type) {
            "folder-offer" -> {
                val now = SystemClock.elapsedRealtime()
                val offer = if (canChoose() && now - lastOfferAt >= offerInterval) parseFolderOffer(event, id, packetBytes) else null
                if (offer == null) {
                    if (incoming?.offer?.id != id && outgoing?.id != id) send(packet("folder-cancel", id))
                    return
                }
                lastOfferAt = now
                incoming = Incoming(offer, resume = peerResume && event.opt("resume") == true)
                armTimeout(consentTimeout)
                onReady(peerReady)
                prompt(offer)
            }
            "folder-accept" -> {
                val upload = outgoing?.takeIf { it.id == id && !it.accepted && it.source != null } ?: return
                val total = checkNotNull(upload.source).offer.fileIndices.size
                val completed = if (upload.resume) {
                    folderWireInteger(event.opt("completed"))?.takeIf { it in 0..total }?.toInt()
                } else 0
                if (completed == null) {
                    abort("对方的文件夹续传位置无效")
                    return
                }
                upload.accepted = true
                upload.next = completed
                offerNext(upload)
            }
            "folder-finish" -> {
                val receive = incoming?.takeIf { it.offer.id == id } ?: return
                if (receive.directories == null || receive.memberId != null || receive.next != receive.offer.fileIndices.size) {
                    abort("文件夹清单与已接收的文件不一致")
                    return
                }
                if (!send(packet("folder-done", id))) {
                    abort("无法确认文件夹传输完成", notify = false)
                    return
                }
                incoming = null
                main.removeCallbacks(timeout)
                onReady(peerReady)
                status("文件夹已接收 · ${receive.offer.fileIndices.size} 个文件")
            }
            "folder-done" -> {
                val upload = outgoing?.takeIf { it.id == id && it.accepted } ?: return
                val source = upload.source ?: return
                if (upload.next != source.offer.fileIndices.size) return
                outgoing = null
                main.removeCallbacks(timeout)
                onReady(peerReady)
                status("文件夹已发送 · ${source.offer.fileIndices.size} 个文件")
            }
            "folder-cancel" -> {
                if (outgoing?.id == id || incoming?.offer?.id == id) {
                    abort("对方拒绝或取消了文件夹传输，已校验的文件已保留", notify = false)
                }
            }
        }
    }

    private fun offerNext(upload: Outgoing) {
        val source = checkNotNull(upload.source)
        val index = source.offer.fileIndices.getOrNull(upload.next)
        if (index == null) {
            if (send(packet("folder-finish", upload.id))) armTimeout()
            else abort("无法发送文件夹结束确认")
            return
        }
        val entry = source.offer.entries[index]
        val offer = FileOffer(randomId(16), entry.parts.last(), checkNotNull(entry.size), checkNotNull(entry.sha256),
            FolderMember(upload.id, index))
        if (!sendMember(offer, source.children.getValue(index))) abort("无法发送文件夹中的文件")
        else {
            armTimeout()
            status("正在发送文件夹 · ${upload.next + 1}/${source.offer.fileIndices.size} · ${offer.name}")
        }
    }

    fun handleMember(offer: FileOffer): Boolean {
        val binding = offer.folder ?: return false
        val receive = incoming?.takeIf { it.offer.id == binding.folder } ?: return false
        val directories = receive.directories ?: return false
        val index = receive.offer.fileIndices.getOrNull(receive.next) ?: return false
        val entry = receive.offer.entries[index]
        if (receive.memberId != null || offer.id == binding.folder || binding.index != index || offer.name != entry.parts.last() ||
            offer.size != entry.size || offer.sha256 != entry.sha256 || !receive.memberIds.add(offer.id)) {
            abort("文件夹清单与传入文件不一致")
            return false
        }
        val target = FolderTarget(directories.getValue(entry.parts.dropLast(1)), receive.active::get)
        receive.memberId = offer.id
        armTimeout()
        receiveMember(offer, target)
        return true
    }

    fun uploadFinished(offer: FileOffer, sent: Boolean) {
        val upload = outgoing?.takeIf { it.id == offer.folder?.folder } ?: return
        if (!sent) {
            abort("文件夹中的文件发送失败，已校验的文件已保留")
            return
        }
        upload.next++
        offerNext(upload)
    }

    fun downloadFinished(offer: FileOffer, saved: Boolean) {
        val receive = incoming?.takeIf { it.memberId == offer.id } ?: return
        receive.memberId = null
        if (!saved) {
            abort("文件夹中的文件校验或保存失败，已校验的文件已保留")
            return
        }
        receive.next++
        armTimeout()
        status("正在接收文件夹 · ${receive.next}/${receive.offer.fileIndices.size}")
    }

    fun progress(offer: FileOffer) {
        if (offer.folder != null && busy()) armTimeout()
    }

    fun cancel() { abort("已取消文件夹传输，已校验的文件已保留") }

    private fun armTimeout(delay: Long = idleTimeout) {
        main.removeCallbacks(timeout)
        main.postDelayed(timeout, delay)
    }

    private fun abort(reason: String, notify: Boolean = true) {
        val upload = outgoing
        val receive = incoming
        val id = upload?.id ?: receive?.offer?.id ?: return
        outgoing = null
        incoming = null
        upload?.active?.set(false)
        receive?.active?.set(false)
        main.removeCallbacks(timeout)
        if (receive != null) prompt(null)
        abortMember(id)
        if (notify && (receive != null || upload?.source != null)) send(packet("folder-cancel", id))
        onReady(peerReady)
        status(reason)
    }

    private fun setPeerReady(value: Boolean) {
        if (peerReady != value) {
            peerReady = value
            onReady(value)
        }
    }

    private fun stopRetry() {
        main.removeCallbacks(helloRetry)
        retrying = false
    }

    fun close() {
        closed = true
        stopRetry()
        setPeerReady(false)
        abort("文件夹传输已结束，已校验的文件已保留", notify = false)
    }

    companion object {
        private const val idleTimeout = 60_000L
        private const val consentTimeout = 120_000L
        private const val offerInterval = 750L
        private fun packet(type: String, id: String) = JSONObject().put("type", type).put("id", id)
    }
}
