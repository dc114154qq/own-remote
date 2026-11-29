package app.ownremote.client

import org.json.JSONObject
import java.util.Locale

internal enum class RemoteFileFilter(val wire: String, val label: String) {
    ALL("all", "全部"), PHOTOS("photos", "照片"), VIDEOS("videos", "视频")
}

internal data class RemoteFileEntry(val id: String, val name: String, val directory: Boolean, val size: Long = 0) {
    val downloadable get() = !directory && size <= 64L * 1024L * 1024L * 1024L
}

internal data class RemoteFilePage(val entries: List<RemoteFileEntry>, val nextOffset: Int?)

internal enum class RemotePreviewKind(val title: String) {
    IMAGE("预览照片"), VIDEO("预览视频")
}

internal fun remotePreviewKind(name: String): RemotePreviewKind? = when (name.substringAfterLast('.', "").lowercase(Locale.ROOT)) {
    "jpg", "jpeg", "png", "webp", "gif", "bmp" -> RemotePreviewKind.IMAGE
    "mp4", "m4v", "webm", "mov", "mkv", "3gp" -> RemotePreviewKind.VIDEO
    else -> null
}

internal fun RemoteFileEntry.previewKind(): RemotePreviewKind? =
    if (downloadable && size <= folderMaxFileBytes) remotePreviewKind(name) else null

internal class BrowseDownloadAdmission(private val id: String, val epoch: String) {
    private enum class State { BEFORE_RESUME, WAITING, ADMITTED, CLOSED }
    private var state = State.BEFORE_RESUME

    val admitted get() = state == State.ADMITTED

    fun beginResume(): Boolean {
        if (state != State.BEFORE_RESUME) return false
        state = State.WAITING
        return true
    }

    fun acknowledge(event: JSONObject, currentEpoch: Boolean): Boolean {
        if (state != State.WAITING || !currentEpoch || event.opt("id") != id ||
            folderWireInteger(event.opt("v")) != 1L) return false
        state = State.ADMITTED
        return true
    }

    fun close() { state = State.CLOSED }
}

private val browseToken = Regex("[0-9a-f]{32}")
private const val browsePageSize = 60
private const val browseMaxOffset = 10_000
private const val browseMaxPacketSize = 32_768
private const val maxBrowseOffers = 2048

internal fun readRemoteFilePage(event: JSONObject, offset: Int): RemoteFilePage? {
    if (event.opt("ok") != true || !event.has("nextOffset") || offset !in 0..browseMaxOffset) return null
    val list = event.optJSONArray("entries") ?: return null
    if (list.length() > browsePageSize) return null
    val nextOffset = if (event.isNull("nextOffset")) null
    else folderWireInteger(event.opt("nextOffset"))?.takeIf { it in (offset + 1L)..minOf(browseMaxOffset, offset + browsePageSize).toLong() }?.toInt()
        ?: return null
    val ids = HashSet<String>()
    val entries = (0 until list.length()).map { index ->
        val record = list.optJSONObject(index) ?: return null
        val id = (record.opt("id") as? String)?.takeIf(browseToken::matches) ?: return null
        val name = (record.opt("name") as? String)?.takeIf(::validFolderComponent) ?: return null
        if (!ids.add(id)) return null
        when (record.opt("kind")) {
            "directory" -> RemoteFileEntry(id, name, directory = true)
            "file" -> {
                val size = folderWireInteger(record.opt("size"))?.takeIf { it in 0..(1024L * 1024L * 1024L * 1024L) } ?: return null
                RemoteFileEntry(id, name, directory = false, size)
            }
            else -> return null
        }
    }
    return RemoteFilePage(entries, nextOffset)
}

internal class RemoteFileBrowser(
    private val ready: () -> Boolean,
    private val send: (JSONObject) -> Boolean,
    private val token: () -> String,
    private val later: (Runnable, Long) -> Unit,
    private val remove: (Runnable) -> Unit,
    private val changed: (Boolean) -> Unit,
) {
    private sealed class Request(val id: String) {
        class List(id: String, val offset: Int, val complete: (RemoteFilePage?) -> Unit) : Request(id)
        class Download(id: String, val entry: RemoteFileEntry, val preview: Boolean, val complete: (Boolean) -> Unit) : Request(id)
    }

    private var closed = false
    private var online = false
    private var answered = false
    private var helloAttempts = 0
    private var epoch: String? = null
    private var previewEnabled = false
    private var pending: Request? = null
    private val admittedOfferIds = HashSet<String>()
    private val hello = Runnable { sendHello() }
    private val timeout = Runnable { cancel() }

    fun available() = !closed && online && ready() && epoch != null

    fun ownsEpoch(value: String) = available() && value == epoch

    fun canPreview() = available() && previewEnabled

    fun refresh() {
        val next = !closed && ready()
        if (online == next) return
        online = next
        if (next) sendHello() else {
            answered = false
            helloAttempts = 0
            remove(hello)
            replaceEpoch(null, false)
        }
    }

    private fun sendHello() {
        if (!online || !ready() || answered || helloAttempts >= 6) return
        helloAttempts++
        send(packet("browse-hello"))
        later(hello, 1500)
    }

    private fun replaceEpoch(next: String?, preview: Boolean) {
        if (next == epoch && preview == previewEnabled) return
        val hadEpoch = epoch != null
        epoch = next
        previewEnabled = preview
        // An already open list belongs to its old epoch and must be discarded.
        if (hadEpoch) changed(false)
        cancel()
        if (next != null) changed(true)
    }

    private fun packet(type: String) = JSONObject().put("type", type).put("v", 1)

    private fun begin(type: String, request: Request, fields: JSONObject.() -> Unit) {
        val activeEpoch = epoch
        if (activeEpoch == null || !available() || pending != null) {
            reject(request)
            return
        }
        val event = packet(type).put("request", request.id).put("epoch", activeEpoch).apply(fields)
        pending = request
        later(timeout, if (request is Request.Download) 60_000 else 10_000)
        if (!send(event)) cancel()
    }

    fun list(folder: String, filter: RemoteFileFilter, offset: Int, complete: (RemoteFilePage?) -> Unit) {
        if (offset !in 0..browseMaxOffset || folder.isNotEmpty() && !browseToken.matches(folder)) {
            complete(null)
            return
        }
        begin("browse-list", Request.List(token(), offset, complete)) {
            put("folder", folder).put("filter", filter.wire).put("offset", offset)
        }
    }

    fun download(entry: RemoteFileEntry, preview: Boolean = false, complete: (Boolean) -> Unit) {
        if (!entry.downloadable || !browseToken.matches(entry.id) ||
            preview && (!canPreview() || entry.previewKind() == null)) {
            complete(false)
            return
        }
        val type = if (preview) "browse-preview" else "browse-download"
        begin(type, Request.Download(token(), entry, preview, complete)) { put("entry", entry.id) }
    }

    fun receive(type: String, event: JSONObject, size: Int) {
        if (!online || closed || !ready() || size > browseMaxPacketSize || folderWireInteger(event.opt("v")) != 1L) return
        if (type == "browse-state") {
            if (size > 180) return
            val enabled = event.opt("enabled") as? Boolean ?: return
            val next = if (enabled) {
                (event.opt("epoch") as? String)?.takeIf(browseToken::matches) ?: return
            } else null
            answered = true
            remove(hello)
            replaceEpoch(next, enabled && event.opt("preview") == true)
            return
        }
        val request = pending ?: return
        if (event.opt("request") != request.id || event.opt("epoch") != epoch) return
        if (request is Request.List && type == "browse-list-result") {
            clearPending()
            request.complete(readRemoteFilePage(event, request.offset))
        } else if (request is Request.Download &&
            type == (if (request.preview) "browse-preview-result" else "browse-download-result") &&
            event.opt("ok") == false) {
            cancel()
        }
    }

    fun acceptsOffer(event: JSONObject, id: String, name: String, size: Long): Boolean {
        val request = pending as? Request.Download ?: return false
        if (!available() || event.opt("browseEpoch") != epoch || event.opt("browseRequest") != request.id ||
            name != request.entry.name || size != request.entry.size ||
            (if (request.preview) !canPreview() || event.opt("browsePurpose") != "preview" else event.has("browsePurpose")) ||
            admittedOfferIds.size >= maxBrowseOffers || !admittedOfferIds.add(id)) return false
        clearPending()
        request.complete(true)
        return true
    }

    private fun clearPending() {
        pending = null
        remove(timeout)
    }

    private fun reject(request: Request) = when (request) {
        is Request.List -> request.complete(null)
        is Request.Download -> request.complete(false)
    }

    fun cancel() {
        val request = pending ?: return
        clearPending()
        reject(request)
    }

    fun close() {
        closed = true
        refresh()
        admittedOfferIds.clear()
    }
}
