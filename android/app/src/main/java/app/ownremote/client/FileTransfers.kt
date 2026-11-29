package app.ownremote.client

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.StatFs
import android.os.SystemClock
import android.provider.OpenableColumns
import android.provider.DocumentsContract
import android.util.Base64
import org.json.JSONObject
import org.webrtc.DataChannel
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

internal data class FileOffer(
    val id: String,
    val name: String,
    val size: Long,
    val sha256: String,
    val folder: FolderMember? = null,
    val browseEpoch: String? = null,
) {
    fun event(): JSONObject = JSONObject().put("type", "offer").put("id", id)
        .put("name", name).put("size", size).put("sha256", sha256).also { event ->
            folder?.let { event.put("folder", it.folder).put("index", it.index) }
        }
}

internal class FileTransfers(
    context: Context,
    private val origin: String,
    private val localDevice: String,
    private val peer: String,
    private val channel: DataChannel,
    private val status: (String) -> Unit,
    private val askToSave: (FileOffer) -> Unit,
    private val onChannelState: ((DataChannel.State) -> Unit)? = null,
    private val canStartTransfer: () -> Boolean = { true },
    onFolderReady: (Boolean) -> Unit = {},
    askToSaveFolder: (FolderOffer?) -> Unit = {},
    canBrowseFiles: () -> Boolean = { false },
    onBrowseReady: (Boolean) -> Unit = {},
    private val onBrowseOfferCancelled: (FileOffer) -> Unit = {},
) {
    private val resolver = context.applicationContext.contentResolver
    private val cache = File(context.cacheDir, "partial-transfers")
    private val previews = RemotePreviewCache.directory(context.cacheDir)
    private val previewsAvailable = RemotePreviewCache.sweepOnce(context.cacheDir)
    private val main = Handler(Looper.getMainLooper())
    private val uploadWorker = Executors.newSingleThreadExecutor()
    private val downloadWorker = Executors.newSingleThreadExecutor()
    @Volatile private var closed = false
    @Volatile private var authorized = false
    private var outgoing: Upload? = null
    private val queuedUploads = ArrayDeque<Uri>()
    private var uploadBatchSize = 0
    private var uploadBatchSent = 0
    private var uploadBatchSkipped = 0
    private var uploadSelectionOverflow = false
    private var uploadInvalidSelection = false
    @Volatile private var pendingUploadCancel: String? = null
    private val uploadRetryPosted = AtomicBoolean()
    private val resumeUpload = Runnable { outgoing?.let(::uploadChunk) }
    private var preparing = false
    @Volatile private var uploadSelectionRevision = 0
    private var offered: FileOffer? = null
    private var incoming: Download? = null
    private var preview: Preview? = null
    private var readStream: InputStream? = null
    private val inboundPending = AtomicInteger()
    private val folderStorage = FolderStorage(resolver)
    private val folders = FolderTransfers(folderStorage, main, uploadWorker, downloadWorker, ::available, canStartTransfer, ::legacyBusy,
        ::send, status, onFolderReady, askToSaveFolder,
        { uri, limit, active -> digest({ resolver.openInputStream(uri) }, limit, active) },
        ::sendFolderMember, ::receiveFolderMember, ::abortFolderMember)
    private val browser = RemoteFileBrowser(
        ready = { available() && canStartTransfer() && canBrowseFiles() },
        send = ::send,
        token = { java.util.UUID.randomUUID().toString().replace("-", "") },
        later = { runnable, delay -> main.postDelayed(runnable, delay) },
        remove = main::removeCallbacks,
        changed = { available ->
            if (!available) {
                closePreview(revoked = true)
                revokeUnadmittedBrowse()
            }
            onBrowseReady(available)
        },
    )

    private class Upload(val offer: FileOffer, val uri: Uri) {
        var window: FileUploadWindow? = null
        var sourceReady = false
        var reading = false
        var pending: JSONObject? = null
        var nextSendAt = 0L
        var lastProgressAt = -100L
    }

    private class Preview(val update: (RemotePreviewUpdate) -> Unit) {
        val active = AtomicBoolean(true)
        var file: File? = null
    }

    private class Download(
        val offer: FileOffer,
        val target: Uri?,
        val part: File,
        val folderTarget: FolderTarget? = null,
        val preview: Preview? = null,
    ) {
        val cancelled = AtomicBoolean()
        val admission = offer.browseEpoch?.let { BrowseDownloadAdmission(offer.id, it) }
        val admitted get() = admission?.admitted != false
        var admissionTimer: Runnable? = null
        var offset = 0L
        var queued = 0L
        var pendingWrites = 0
        var finishing = false
    }

    init {
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {
                // WebRTC reports drained bytes here. send() checks the current buffer size.
                if (pendingUploadCancel != null && uploadRetryPosted.compareAndSet(false, true)) {
                    publish {
                        // Allow another callback to post if the buffer drains during this retry.
                        uploadRetryPosted.set(false)
                        offerNextUpload()
                    }
                }
            }
            override fun onStateChange() = publish {
                val state = channel.state()
                folders.refresh()
                browser.refresh()
                if (state == DataChannel.State.OPEN) {
                    offerNextUpload()
                    outgoing?.let(::uploadChunk)
                }
                if (state == DataChannel.State.CLOSED) {
                    if (hasPendingTransfer()) status("文件通道已关闭")
                    close()
                }
                onChannelState?.invoke(state)
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val count = buffer.data.remaining()
                if (buffer.binary || count !in 2..140_000) return
                if (inboundPending.incrementAndGet() > 32) {
                    inboundPending.decrementAndGet()
                    return
                }
                val bytes = ByteArray(count).also { buffer.data.get(it) }
                main.post {
                    inboundPending.decrementAndGet()
                    if (available()) receive(bytes)
                }
            }
        })
    }

    fun allow(allowed: Boolean) {
        authorized = allowed
        folders.refresh()
        browser.refresh()
        if (allowed) {
            offerNextUpload()
            outgoing?.let(::uploadChunk)
        }
    }

    fun available(): Boolean = !closed && authorized && channel.state() == DataChannel.State.OPEN

    fun channelState(): DataChannel.State? = if (closed) null else channel.state()

    fun hasPendingTransfer(): Boolean =
        folders.busy() || legacyBusy()

    private fun legacyBusy(): Boolean =
        preparing || outgoing != null || queuedUploads.isNotEmpty() || pendingUploadCancel != null ||
            offered != null || incoming != null

    fun canChooseUpload(): Boolean =
        available() && canStartTransfer() && !folders.busy() && !preparing && outgoing == null &&
            queuedUploads.isEmpty() && pendingUploadCancel == null

    fun rejectPendingOffers() {
        uploadSelectionRevision++
        queuedUploads.clear()
        offered?.let {
            offered = null
            cancel(it.id)
        }
        folders.rejectPendingOffers()
        browser.refresh()
        outgoing?.takeIf { it.offer.folder == null && it.window == null }?.let {
            endUpload(it.offer.id, "已取消尚未确认的文件传输")
        }
    }

    fun folderReady() = folders.ready()

    fun browseReady() = browser.available()

    fun previewReady() = previewsAvailable && browser.canPreview()

    fun previewRemoteFile(entry: RemoteFileEntry, update: (RemotePreviewUpdate) -> Unit): Boolean {
        if (!previewReady() || entry.previewKind() == null || preview != null || incoming != null ||
            offered != null || folders.busy()) return false
        val ticket = Preview(update)
        preview = ticket
        ticket.update(RemotePreviewUpdate.Progress("正在校验远端文件…"))
        browser.download(entry, preview = true) { accepted ->
            if (!accepted && preview === ticket) {
                preview = null
                ticket.active.set(false)
                ticket.update(RemotePreviewUpdate.Failed("无法打开预览，请重试或下载文件。"))
            }
        }
        return true
    }

    fun closePreview() { closePreview(revoked = false) }

    private fun closePreview(revoked: Boolean) {
        val ticket = preview ?: return
        preview = null
        ticket.active.set(false)
        browser.cancel()
        incoming?.takeIf { it.preview === ticket }?.let {
            abortDownload(it, "预览已关闭")
        }
        ticket.file?.let { file -> downloadWorker.execute { file.delete() } }
        ticket.file = null
        if (revoked) ticket.update(RemotePreviewUpdate.Revoked)
    }

    fun refreshBrowse() { browser.refresh() }

    fun cancelBrowse() { browser.cancel() }

    fun browseList(folder: String, filter: RemoteFileFilter, offset: Int, complete: (RemoteFilePage?) -> Unit) {
        browser.list(folder, filter, offset, complete)
    }

    fun browseDownload(entry: RemoteFileEntry, complete: (Boolean) -> Unit) {
        if (offered != null || incoming != null || folders.busy()) complete(false)
        else browser.download(entry, complete = complete)
    }

    fun folderBusy() = folders.busy()

    fun cancelFolder() { folders.cancel() }

    fun canChooseFolder() = folders.canChoose()

    fun beginFolderChoice() = folders.beginChoice()

    fun chooseFolder(uri: Uri?) { folders.choose(uri) }

    fun chooseFolderDestination(offer: FolderOffer, uri: Uri?) { folders.chooseDestination(offer, uri) }

    fun chooseUploads(uris: Sequence<Uri?>) {
        if (!canChooseUpload()) {
            status("当前无法发送文件")
            return
        }
        val items = uris.take(maxUploadSelectionEntries + 1).toList()
        val examined = items.take(maxUploadSelectionEntries)
        val selection = examined.filterNotNull().filter { it.scheme == "content" }.distinct()
        if (selection.isEmpty()) {
            status("未选择可读取的文件")
            return
        }
        queuedUploads.addAll(selection.take(maxUploadSelection))
        uploadBatchSize = queuedUploads.size
        uploadBatchSent = 0
        uploadBatchSkipped = 0
        uploadSelectionOverflow = selection.size > maxUploadSelection || items.size > maxUploadSelectionEntries
        uploadInvalidSelection = examined.any { it?.scheme != "content" }
        offerNextUpload()
    }

    private fun offerNextUpload() {
        if (!available() || preparing || outgoing != null) return
        pendingUploadCancel?.let { id ->
            if (!cancel(id)) return
            pendingUploadCancel = null
        }
        if (!canStartTransfer()) return
        val uri = queuedUploads.removeFirstOrNull() ?: return
        preparing = true
        val revision = uploadSelectionRevision
        uploadStatus("正在计算文件校验值")
        uploadWorker.execute {
            val result = runCatching {
                val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                    ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
                    ?.takeIf(::validName) ?: "文件"
                val (hash, size) = digest({ resolver.openInputStream(uri) }, active = { revision == uploadSelectionRevision })
                FileOffer(randomId(16), name, size, hash)
            }
            publish {
                preparing = false
                if (revision != uploadSelectionRevision || !canStartTransfer()) return@publish
                if (!available()) {
                    queuedUploads.addFirst(uri)
                    return@publish
                }
                result.fold(onSuccess = { offer ->
                    if (send(offer.event())) {
                        outgoing = Upload(offer, uri)
                        val waiting = "等待 Windows 选择保存位置"
                        uploadStatus(if (uploadBatchSize > 1) "$waiting · ${offer.name}" else waiting)
                    } else {
                        finishUploadItem("文件请求发送失败")
                    }
                }, onFailure = { finishUploadItem("无法读取文件，最大支持 64 GiB") })
            }
        }
    }

    private fun uploadStatus(message: String) {
        status(buildList {
            add(message)
            if (queuedUploads.isNotEmpty()) add("排队 ${queuedUploads.size} 个")
            if (uploadBatchSize > 1 && uploadBatchSkipped > 0) add("已跳过 $uploadBatchSkipped 个")
            if (uploadSelectionOverflow) add("已跳过超出上限的选择（最多 $maxUploadSelection 个）")
            if (uploadInvalidSelection) add("已跳过无效的选择")
        }.joinToString(" · "))
    }

    private fun finishUploadItem(reason: String, sent: Boolean = false) {
        if (sent) uploadBatchSent++ else uploadBatchSkipped++
        if (queuedUploads.isEmpty() && uploadBatchSize > 1) {
            val summary = "批量发送结束 · 已发送 $uploadBatchSent 个"
            uploadStatus(if (sent) summary else "$summary · $reason")
        } else {
            uploadStatus(reason)
        }
        offerNextUpload()
    }

    fun save(offer: FileOffer, target: Uri?) {
        if (offered !== offer || !available()) return
        offered = null
        if (target?.scheme != "content" || !canStartTransfer() || offer.browseEpoch?.let { !browser.ownsEpoch(it) } == true) {
            cancel(offer.id)
            return
        }
        val key = hashOf("$origin\n$localDevice\n$peer\n${offer.size}\n${offer.sha256}".toByteArray(Charsets.UTF_8))
        startDownload(Download(offer, target, File(cache, "$key.part")))
    }

    private fun sendFolderMember(offer: FileOffer, uri: Uri): Boolean {
        if (outgoing != null || !send(offer.event())) return false
        outgoing = Upload(offer, uri)
        return true
    }

    private fun receiveFolderMember(offer: FileOffer, target: FolderTarget) {
        check(incoming == null)
        startDownload(Download(offer, null, File(cache, "folder-${randomId(16)}.part"), target))
    }

    private fun abortFolderMember(folder: String) {
        outgoing?.takeIf { it.offer.folder?.folder == folder }?.let {
            outgoing = null
            main.removeCallbacks(resumeUpload)
            uploadWorker.execute { runCatching { readStream?.close() }; readStream = null }
        }
        incoming?.takeIf { it.offer.folder?.folder == folder }?.let {
            incoming = null
            releaseDownload(it)
        }
    }

    private fun startDownload(transfer: Download) {
        val offer = transfer.offer
        if (transfer.preview == null && transfer.folderTarget == null && liveParts.putIfAbsent(transfer.part, transfer) != null) {
            cancel(offer.id)
            status("这个文件已在另一个会话接收")
            return
        }
        incoming = transfer
        downloadWorker.execute {
            val start = runCatching {
                check(downloadActive(transfer))
                val directory = if (transfer.preview == null) cache else previews
                check(directory.isDirectory || directory.mkdirs())
                if (transfer.folderTarget != null) check(transfer.part.createNewFile())
                if (transfer.preview != null) check(transfer.part.createNewFile())
                RandomAccessFile(transfer.part, "rw").use { local ->
                    if (local.length() > offer.size) local.setLength(0)
                    require(StatFs(directory.absolutePath).availableBytes >= offer.size - local.length() + 16 * 1024 * 1024)
                    local.length()
                }
            }
            publish {
                if (incoming !== transfer) return@publish
                start.fold(onSuccess = { offset ->
                    transfer.offset = offset
                    transfer.queued = offset
                    val admission = transfer.admission
                    if (admission != null && (!browser.ownsEpoch(admission.epoch) || !admission.beginResume())) {
                        abortDownload(transfer, "远端文件共享已撤销")
                        return@fold
                    }
                    if (!send(message("resume", offer.id).put("offset", offset))) {
                        abortDownload(transfer, "文件传输通道已断开", notify = false)
                        return@fold
                    }
                    if (admission == null) startAdmittedDownload(transfer)
                    else {
                        progress(transfer, "等待被控端确认${if (transfer.preview == null) "下载" else "预览"}")
                        transfer.admissionTimer = Runnable {
                            if (incoming === transfer && !transfer.admitted) {
                                abortDownload(transfer, "被控端未确认下载")
                            }
                        }.also { main.postDelayed(it, 10_000) }
                    }
                }, onFailure = { abortDownload(transfer, "存储空间不足或文件无法保存") })
            }
        }
    }

    private fun startAdmittedDownload(transfer: Download) {
        if (transfer.offset == transfer.offer.size) finishDownload(transfer)
        else progress(transfer, "正在接收 ${transfer.offer.name}")
    }

    private fun progress(transfer: Download, message: String) {
        val ticket = transfer.preview
        if (ticket == null) status(message)
        else if (preview === ticket) ticket.update(RemotePreviewUpdate.Progress(message))
    }

    private fun acknowledgeBrowseResume(event: JSONObject, size: Int) {
        val transfer = incoming ?: return
        val admission = transfer.admission ?: return
        if (size > 180 || !admission.acknowledge(event, browser.ownsEpoch(admission.epoch))) return
        transfer.admissionTimer?.let(main::removeCallbacks)
        transfer.admissionTimer = null
        startAdmittedDownload(transfer)
    }

    private fun revokeUnadmittedBrowse() {
        offered?.takeIf { it.browseEpoch != null }?.let {
            offered = null
            cancel(it.id)
            onBrowseOfferCancelled(it)
        }
        incoming?.takeIf { !it.admitted }?.let { abortDownload(it, "远端文件共享已撤销") }
    }

    private fun receive(bytes: ByteArray) {
        runCatching {
            val event = JSONObject(bytes.toString(Charsets.UTF_8))
            val type = event.opt("type") as? String ?: return
            if (type == "browse-resume-ok") {
                acknowledgeBrowseResume(event, bytes.size)
                return
            }
            if (type.startsWith("browse-")) {
                browser.receive(type, event, bytes.size)
                return
            }
            val id = event.opt("id") as? String ?: return
            if (type.startsWith("folder-")) {
                folders.handle(event, type, id, bytes.size)
                return
            }
            require(fromBase64(id, 16).size == 16)
            when (type) {
                "offer" -> receiveOffer(event, id)
                "resume" -> beginUpload(id, event.getLong("offset"))
                "chunk" -> receiveChunk(event, id)
                "ack" -> acknowledge(id, event.getLong("offset"))
                "done" -> finishUpload(id)
                "cancel" -> {
                    if (outgoing?.offer?.id == id) endUpload(id, "对方拒绝或取消了接收", notify = false)
                    incoming?.takeIf { it.offer.id == id }?.let {
                        if (!it.finishing || it.folderTarget != null || it.preview != null) abortDownload(it, "对方取消了接收", notify = false)
                    }
                    offered?.takeIf { it.id == id }?.let {
                        offered = null
                        if (it.browseEpoch != null) onBrowseOfferCancelled(it)
                    }
                }
            }
        }
    }

    private fun receiveOffer(event: JSONObject, id: String) {
        if (offered != null || incoming != null) { cancel(id); return }
        val name = event.opt("name") as? String ?: return
        val size = folderWireInteger(event.opt("size")) ?: return
        val sha256 = event.opt("sha256") as? String ?: return
        if (!validName(name) || size !in 0..maxFileSize || !sha256.matches(digestPattern)) {
            cancel(id)
            return
        }
        val browse = event.has("browseRequest") || event.has("browseEpoch") || event.has("browsePurpose")
        if (event.has("folder") || event.has("index")) {
            if (browse) { cancel(id); return }
            val folder = (event.opt("folder") as? String)?.takeIf(folderIdPattern::matches)
            val index = folderWireInteger(event.opt("index"))?.takeIf { it in 0 until folderMaxEntries }?.toInt()
            if (folder == null || index == null || !folderIdPattern.matches(id) || id == folderHelloId ||
                !folders.handleMember(FileOffer(id, name, size, sha256, FolderMember(folder, index)))) cancel(id)
            return
        }
        if (!canStartTransfer() || folders.busy()) { cancel(id); return }
        if (browse && !browser.acceptsOffer(event, id, name, size)) { cancel(id); return }
        val epoch = if (browse) event.getString("browseEpoch") else null
        val offer = FileOffer(id, name, size, sha256, browseEpoch = epoch)
        if (event.opt("browsePurpose") == "preview") {
            val ticket = preview
            if (ticket == null || !ticket.active.get() || remotePreviewKind(name) == null || epoch == null) {
                cancel(id)
                return
            }
            val temp = RemotePreviewCache.newFile(previews)
            ticket.file = temp
            startDownload(Download(offer, null, temp, preview = ticket))
        } else {
            offered = offer
            askToSave(offer)
        }
    }

    private fun beginUpload(id: String, offset: Long) {
        val transfer = outgoing ?: return
        if (transfer.offer.id != id || transfer.window != null) return
        if (offset !in 0..transfer.offer.size || (transfer.offer.folder != null && offset != 0L)) {
            endUpload(id, "对方的续传位置无效")
            return
        }
        transfer.window = FileUploadWindow(transfer.offer.size, offset)
        folders.progress(transfer.offer)
        if (offset == transfer.offer.size) return
        uploadWorker.execute {
            val result = runCatching {
                readStream?.close()
                readStream = resolver.openInputStream(transfer.uri) ?: error("source unavailable")
                skipExactly(checkNotNull(readStream), offset)
            }
            publish {
                if (outgoing !== transfer) return@publish
                if (result.isSuccess) {
                    transfer.sourceReady = true
                    uploadChunk(transfer)
                } else endUpload(id, "无法读取续传位置")
            }
        }
    }

    private fun uploadChunk(transfer: Upload) {
        if (outgoing !== transfer) return
        main.removeCallbacks(resumeUpload)
        if (!available() || !transfer.sourceReady || transfer.reading) return
        val window = checkNotNull(transfer.window)
        val count = window.nextChunkSize()
        if (count == 0) return
        if (channel.bufferedAmount() > sendBufferLimit - maxChunkMessageBytes) {
            main.postDelayed(resumeUpload, 15)
            return
        }
        transfer.pending?.let { chunk ->
            if (SystemClock.uptimeMillis() < transfer.nextSendAt) {
                main.postAtTime(resumeUpload, transfer.nextSendAt)
                return
            }
            if (!send(chunk)) {
                if (available()) endUpload(transfer.offer.id, "文件发送通道已断开")
                return
            }
            window.markSent(count)
            transfer.pending = null
            val waitMs = (count * 1000L + uploadBytesPerSecond - 1) / uploadBytesPerSecond
            transfer.nextSendAt = SystemClock.uptimeMillis() + waitMs
        }
        val size = window.nextChunkSize()
        if (size == 0) return
        val offset = window.sent
        transfer.reading = true
        uploadWorker.execute {
            val result = runCatching {
                val input = checkNotNull(readStream)
                val data = ByteArray(size)
                androidReadFully(input, data)
                message("chunk", transfer.offer.id).put("offset", offset)
                    .put("bytes", Base64.encodeToString(data, Base64.NO_WRAP))
            }
            publish {
                if (outgoing !== transfer) return@publish
                transfer.reading = false
                result.fold(onSuccess = { chunk ->
                    transfer.pending = chunk
                    uploadChunk(transfer)
                }, onFailure = { endUpload(transfer.offer.id, "无法继续读取文件") })
            }
        }
    }

    private fun acknowledge(id: String, offset: Long) {
        val transfer = outgoing ?: return
        if (transfer.offer.id != id || transfer.window?.acknowledge(offset) != true) return
        folders.progress(transfer.offer)
        val now = SystemClock.uptimeMillis()
        if (now - transfer.lastProgressAt >= 100 || offset == transfer.offer.size) {
            transfer.lastProgressAt = now
            uploadStatus("正在发送 ${progress(offset, transfer.offer.size)}")
        }
        uploadChunk(transfer)
    }

    private fun finishUpload(id: String) {
        val transfer = outgoing ?: return
        if (transfer.offer.id != id || transfer.window?.allSent != true) return
        endUpload(id, "文件已发送并通过校验", notify = false, sent = true)
    }

    private fun receiveChunk(event: JSONObject, id: String) {
        val transfer = incoming ?: return
        if (transfer.offer.id != id || transfer.finishing) return
        if (!transfer.admitted) {
            abortDownload(transfer, "被控端尚未确认下载")
            return
        }
        val offset = event.getLong("offset")
        val encoded = event.getString("bytes")
        val data = if (encoded.length <= (chunkSize + 2) / 3 * 4) {
            runCatching { Base64.decode(encoded, Base64.NO_WRAP) }.getOrNull()
        } else null
        if (offset != transfer.queued || data == null || data.size !in 1..chunkSize ||
            data.size > transfer.offer.size - offset || transfer.pendingWrites >= 16
        ) {
            abortDownload(transfer, "文件分块无效")
            return
        }
        val next = offset + data.size
        transfer.queued = next
        transfer.pendingWrites++
        downloadWorker.execute {
            val success = runCatching {
                check(downloadActive(transfer))
                RandomAccessFile(transfer.part, "rw").use { output ->
                    check(output.length() == offset)
                    output.seek(offset)
                    output.write(data)
                    output.fd.sync()
                }
            }.isSuccess
            publish {
                if (incoming !== transfer) return@publish
                transfer.pendingWrites--
                if (!success) {
                    abortDownload(transfer, "文件写入失败")
                    return@publish
                }
                transfer.offset = next
                folders.progress(transfer.offer)
                send(message("ack", id).put("offset", next))
                if (next == transfer.offer.size) finishDownload(transfer)
                else progress(transfer, "正在接收 ${progress(next, transfer.offer.size)}")
            }
        }
    }

    private fun finishDownload(transfer: Download) {
        if (transfer.finishing || !transfer.admitted) return
        transfer.finishing = true
        progress(transfer, if (transfer.preview == null) "正在校验并保存文件" else "正在校验预览文件")
        downloadWorker.execute {
            val result = runCatching {
                val target = transfer.folderTarget
                val active = { downloadActive(transfer) }
                val (digest, size) = digest(transfer.part::inputStream, offerLimit = target?.let { transfer.offer.size } ?: maxFileSize,
                    active = active)
                if (digest != transfer.offer.sha256 || size != transfer.offer.size) {
                    transfer.part.delete()
                    error("hash mismatch")
                }
                check(active())
                if (transfer.preview == null) {
                    if (target != null) folderStorage.save(target.parent, transfer.offer.name, transfer.part, active)
                    else saveDocument(transfer.part, checkNotNull(transfer.target), active)
                    transfer.part.delete()
                }
            }
            publish {
                if (incoming !== transfer) return@publish
                if (result.isSuccess) {
                    val acknowledged = send(message("done", transfer.offer.id))
                    incoming = null
                    liveParts.remove(transfer.part, transfer)
                    if (transfer.preview != null) {
                        if (preview === transfer.preview && transfer.preview.active.get()) {
                            transfer.preview.update(RemotePreviewUpdate.Ready(transfer.part))
                        } else downloadWorker.execute { transfer.part.delete() }
                    } else if (transfer.folderTarget != null) folders.downloadFinished(transfer.offer, saved = acknowledged)
                    else status("文件已校验并保存")
                } else {
                    abortDownload(transfer, "文件校验或保存失败")
                }
            }
        }
    }

    private fun saveDocument(part: File, target: Uri, active: () -> Boolean) {
        check(active())
        try {
            val file = resolver.openOutputStream(target, "wt") ?: error("destination unavailable")
            file.use { output -> part.inputStream().use { input -> copyDocumentBytes(input, output, active) } }
            check(active())
        } catch (error: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, target) }
            throw error
        }
    }

    private fun downloadActive(transfer: Download): Boolean = !closed && authorized && !transfer.cancelled.get() &&
        transfer.folderTarget?.active?.invoke() != false && transfer.preview?.active?.get() != false

    private fun releaseDownload(transfer: Download) {
        transfer.cancelled.set(true)
        downloadWorker.execute {
            if (transfer.preview != null || transfer.folderTarget != null) transfer.part.delete()
            liveParts.remove(transfer.part, transfer)
        }
    }

    private fun endUpload(id: String, reason: String, notify: Boolean = true, sent: Boolean = false) {
        main.removeCallbacks(resumeUpload)
        val member = outgoing?.offer?.takeIf { it.folder != null }
        if (member != null) {
            outgoing = null
            uploadWorker.execute { runCatching { readStream?.close() }; readStream = null }
            folders.uploadFinished(member, sent)
            return
        }
        if (notify) {
            pendingUploadCancel = id
            if (cancel(id)) pendingUploadCancel = null
        }
        outgoing = null
        uploadWorker.execute { runCatching { readStream?.close() }; readStream = null }
        finishUploadItem(reason, sent)
    }

    private fun abortDownload(transfer: Download, reason: String, notify: Boolean = true) {
        releaseDownload(transfer)
        transfer.admission?.close()
        transfer.admissionTimer?.let(main::removeCallbacks)
        if (transfer.folderTarget != null) {
            incoming = null
            folders.downloadFinished(transfer.offer, saved = false)
            return
        }
        if (notify) cancel(transfer.offer.id)
        incoming = null
        val ticket = transfer.preview
        if (ticket == null) status(reason) else {
            ticket.active.set(false)
            ticket.file = null
            if (preview === ticket) {
                preview = null
                ticket.update(RemotePreviewUpdate.Failed(reason))
            }
        }
    }

    private fun digest(open: () -> InputStream?, offerLimit: Long = maxFileSize, active: () -> Boolean = { true }): Pair<String, Long> {
        val digest = MessageDigest.getInstance("SHA-256")
        var size = 0L
        (open() ?: error("file unavailable")).use { input ->
            val bytes = ByteArray(64 * 1024)
            while (!closed && active()) {
                val count = input.read(bytes)
                if (count < 0) break
                size += count
                require(size <= offerLimit)
                digest.update(bytes, 0, count)
            }
        }
        check(!closed && active())
        return hex(digest.digest()) to size
    }

    private fun skipExactly(input: InputStream, offset: Long) {
        var remaining = offset
        val bytes = ByteArray(64 * 1024)
        while (!closed && remaining > 0) {
            val skipped = input.skip(remaining)
            if (skipped > 0) { remaining -= skipped; continue }
            val count = input.read(bytes, 0, minOf(bytes.size.toLong(), remaining).toInt())
            check(count > 0)
            remaining -= count
        }
        check(remaining == 0L)
    }

    private fun androidReadFully(input: InputStream, bytes: ByteArray) {
        var offset = 0
        while (!closed && offset < bytes.size) {
            val read = input.read(bytes, offset, bytes.size - offset)
            check(read > 0)
            offset += read
        }
        check(offset == bytes.size)
    }

    private fun send(event: JSONObject): Boolean {
        if (!available() || channel.bufferedAmount() > sendBufferLimit) return false
        val bytes = event.toString().toByteArray(Charsets.UTF_8)
        return channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
    }

    private fun cancel(id: String) = send(message("cancel", id))

    fun close() {
        if (closed) return
        closed = true
        closePreview(revoked = true)
        folders.close()
        browser.close()
        incoming?.let(::releaseDownload)
        incoming = null
        queuedUploads.clear()
        outgoing = null
        pendingUploadCancel = null
        main.removeCallbacksAndMessages(null)
        uploadWorker.execute { runCatching { readStream?.close() } }
        uploadWorker.shutdown()
        downloadWorker.shutdown()
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
    }

    private fun publish(action: () -> Unit) { main.post { if (!closed) action() } }

    companion object {
        private const val chunkSize = FileUploadWindow.chunkSize
        private const val maxFileSize = 64L * 1024L * 1024L * 1024L
        private const val maxUploadSelection = 32
        private const val maxUploadSelectionEntries = 256
        private const val sendBufferLimit = 512_000L
        private const val maxChunkMessageBytes = (chunkSize + 2) / 3 * 4 + 128
        private const val uploadBytesPerSecond = 16 * 1024 * 1024
        private val liveParts = ConcurrentHashMap<File, Download>()
        private val digestPattern = Regex("[0-9a-f]{64}")
        private fun message(type: String, id: String) = JSONObject().put("type", type).put("id", id)
        private fun hashOf(bytes: ByteArray) = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
        private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
        private fun validName(name: String) = name.length in 1..128 && name !in setOf(".", "..") &&
            name.none { it.isISOControl() || it == '/' || it == '\\' }
        private fun progress(offset: Long, size: Long) = "${if (size == 0L) 100 else (offset * 100 / size)}%"
    }
}
