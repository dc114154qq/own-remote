package app.ownremote.client

import android.content.ClipData
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import org.json.JSONObject
import org.webrtc.DataChannel
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

internal data class ClipboardImagePrompt(val width: Int, val height: Int, val answer: (Boolean) -> Unit)

internal class ClipboardImages(
    context: Context,
    private val channel: DataChannel,
    private val allowed: () -> Boolean,
    private val status: (String) -> Unit,
    private val showPrompt: (ClipboardImagePrompt?) -> Unit,
    private val publishImage: (ClipData) -> Boolean,
) {
    private val context = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val queued = AtomicInteger()
    private val overflow = AtomicBoolean()
    @Volatile private var closed = false
    private var peerReady = false
    private var retryingHello = false
    private var preparing = false
    private var validating = false
    private var incoming: Incoming? = null
    private var outgoing: Outgoing? = null
    private var lastOfferAt = -offerIntervalMs
    @Volatile private var routeInterrupted = 0
    private var routeAvailable = false

    private class Incoming(val id: String, val length: Int, val body: StringBuilder = StringBuilder(length)) {
        var prompting = false
    }

    private class Outgoing(val id: String, val data: String) {
        var offset = 0
        var accepted = false
    }

    private val receiveTimeout = Runnable { incoming?.let { doneIncoming(it, false) } }
    private val sendTimeout = Runnable {
        outgoing?.let { send(packet("image-cancel", it.id)) }
        doneOutgoing("剪贴板图片发送超时")
    }
    private val sendChunk = Runnable { pumpOutgoing() }
    private val helloRetry = object : Runnable {
        override fun run() {
            if (!available() || peerReady) {
                retryingHello = false
                return
            }
            send(hello())
            main.postDelayed(this, 850)
        }
    }

    init {
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() = publish { refresh() }

            override fun onMessage(buffer: DataChannel.Buffer) {
                val size = buffer.data.remaining()
                if (closed || overflow.get() || buffer.binary || size !in 1..maxWireMessage) return
                val count = queued.incrementAndGet()
                if (count > 128) {
                    queued.decrementAndGet()
                    if (overflow.compareAndSet(false, true)) main.post { close() }
                    return
                }
                val revision = routeInterrupted
                val bytes = ByteArray(size).also { buffer.data.get(it) }
                main.post {
                    queued.decrementAndGet()
                    if (!closed && revision == routeInterrupted) {
                        runCatching { receive(JSONObject(bytes.toString(Charsets.UTF_8))) }
                    }
                }
            }
        })
    }

    private fun available() = !closed && allowed() && channel.state() == DataChannel.State.OPEN

    fun ready() = peerReady && available()

    fun refresh() {
        if (closed) return
        val state = channel.state()
        if (state == DataChannel.State.CLOSED) {
            close()
            return
        }
        val availableNow = available()
        if (routeAvailable != availableNow) {
            routeAvailable = availableNow
            routeInterrupted++
        }
        if (!availableNow) {
            peerReady = false
            stopHelloRetry()
            outgoing?.let { doneOutgoing("连接中断，请重新发送剪贴板图片") }
            incoming?.let { doneIncoming(it, accepted = false, notify = false) }
            return
        }
        if (!peerReady && !retryingHello) {
            retryingHello = true
            helloRetry.run()
        }
    }

    private fun stopHelloRetry() {
        main.removeCallbacks(helloRetry)
        retryingHello = false
    }

    fun sendImage(uri: Uri): Boolean {
        if (!ready() || preparing || outgoing != null || uri.scheme != "content") return false
        preparing = true
        val routeAtSelection = routeInterrupted
        status("正在读取本机剪贴板图片")
        worker.execute {
            val data = runCatching {
                val resolver = context.contentResolver
                val mime = resolver.getType(uri)
                check(mime?.startsWith("image/") == true)
                val bytes = checkNotNull(resolver.openInputStream(uri)).use(::readClipboardImageBytes)
                val png = normalizeClipboardImage(bytes, requirePng = false)
                Base64.encodeToString(png.bytes, Base64.NO_WRAP)
            }.getOrNull()
            publish {
                preparing = false
                if (!ready() || routeInterrupted != routeAtSelection) {
                    status("连接状态已变化，请重新发送剪贴板图片")
                    return@publish
                }
                if (data == null) {
                    status("无法发送剪贴板图片。宽高各限 2048 像素，总像素限 400 万，PNG 限 2 MiB")
                    return@publish
                }
                val image = Outgoing(randomId(16), data)
                outgoing = image
                if (send(packet("image-offer", image.id).put("length", data.length))) {
                    main.postDelayed(sendTimeout, 20_000)
                    status("正在发送剪贴板图片")
                } else doneOutgoing("无法发送剪贴板图片")
            }
        }
        return true
    }

    private fun receive(event: JSONObject) {
        val type = event.opt("type")
        if (type == "image-hello") {
            if (!available() || event.opt("version") != 1) return
            if (!event.has("ack")) {
                if (!send(hello().put("ack", true))) return
            } else if (event.opt("ack") != true) return
            peerReady = true
            stopHelloRetry()
            return
        }
        if (!ready()) return
        val id = (event.opt("id") as? String)?.takeIf(idPattern::matches) ?: return
        when (type) {
            "image-offer" -> receiveOffer(id, event.opt("length") as? Int)
            "image-chunk" -> receiveChunk(id, event.opt("offset") as? Int, event.opt("data") as? String)
            "image-ready" -> outgoing?.takeIf { it.id == id && !it.accepted }?.let {
                it.accepted = true
                main.removeCallbacks(sendTimeout)
                main.postDelayed(sendTimeout, 60_000)
                pumpOutgoing()
            }
            "image-result" -> outgoing?.takeIf { it.id == id }?.let {
                when (event.opt("ok")) {
                    false -> doneOutgoing("对方拒绝或无法接收剪贴板图片")
                    true -> if (it.offset == it.data.length) doneOutgoing("对方已接收剪贴板图片")
                }
            }
            "image-cancel" -> {
                incoming?.takeIf { it.id == id }?.let { doneIncoming(it, accepted = false, notify = false) }
                if (outgoing?.id == id) doneOutgoing("对方取消了剪贴板图片")
            }
        }
    }

    private fun receiveOffer(id: String, length: Int?) {
        val now = SystemClock.elapsedRealtime()
        if (now - lastOfferAt < offerIntervalMs) return
        lastOfferAt = now
        if (incoming != null || validating || length == null || length !in 4..clipboardImageMaxBase64 || length % 4 != 0) {
            send(packet("image-result", id).put("ok", false))
            return
        }
        val image = Incoming(id, length)
        incoming = image
        if (send(packet("image-ready", id))) main.postDelayed(receiveTimeout, 20_000)
        else incoming = null
    }

    private fun receiveChunk(id: String, offset: Int?, data: String?) {
        val image = incoming?.takeIf { it.id == id && it.body.length < it.length } ?: return
        val remaining = image.length - image.body.length
        if (offset != image.body.length || data?.length != minOf(clipboardImageChunkSize, remaining) ||
            !chunkPattern.matches(data)) {
            doneIncoming(image, false)
            return
        }
        image.body.append(data)
        if (image.body.length == image.length) validate(image)
    }

    private fun validate(image: Incoming) {
        main.removeCallbacks(receiveTimeout)
        main.postDelayed(receiveTimeout, 40_000)
        validating = true
        val encoded = image.body.toString()
        worker.execute {
            val png = runCatching {
                val bytes = Base64.decode(encoded, Base64.NO_WRAP)
                check(bytes.size <= clipboardImageMaxBytes && Base64.encodeToString(bytes, Base64.NO_WRAP) == encoded)
                normalizeClipboardImage(bytes, requirePng = true)
            }.getOrNull()
            publish {
                validating = false
                if (incoming !== image) return@publish
                if (!ready() || png == null) {
                    doneIncoming(image, false)
                    return@publish
                }
                image.prompting = true
                showPrompt(ClipboardImagePrompt(png.width, png.height) { accepted ->
                    if (incoming === image && image.prompting) {
                        image.prompting = false
                        if (accepted && ready()) publishCopy(image, png.bytes) else doneIncoming(image, false)
                    }
                })
            }
        }
    }

    private fun publishCopy(image: Incoming, png: ByteArray) {
        validating = true
        worker.execute {
            val file = runCatching { ClipboardImageProvider.stage(context, png) }.getOrNull()
            main.post {
                validating = false
                val accepted = !closed && ready() && incoming === image && file != null &&
                    runCatching { publishImage(ClipboardImageProvider.clip(context, file)) }.getOrDefault(false)
                if (accepted) ClipboardImageProvider.markCurrent(context, checkNotNull(file))
                else file?.delete()
                if (incoming === image) doneIncoming(image, accepted)
            }
        }
    }

    private fun pumpOutgoing() {
        val image = outgoing ?: return
        if (!ready() || !image.accepted || image.offset == image.data.length) return
        if (channel.bufferedAmount() <= 64_000) {
            val end = minOf(image.offset + clipboardImageChunkSize, image.data.length)
            val chunk = packet("image-chunk", image.id).put("offset", image.offset)
                .put("data", image.data.substring(image.offset, end))
            if (!send(chunk)) {
                doneOutgoing("无法发送剪贴板图片")
                return
            }
            image.offset = end
        }
        if (image.offset < image.data.length) main.postDelayed(sendChunk, 16)
    }

    private fun doneIncoming(image: Incoming, accepted: Boolean, notify: Boolean = true) {
        incoming = null
        main.removeCallbacks(receiveTimeout)
        if (image.prompting) showPrompt(null)
        if (notify) send(packet("image-result", image.id).put("ok", accepted))
    }

    private fun doneOutgoing(message: String) {
        outgoing = null
        main.removeCallbacks(sendTimeout)
        main.removeCallbacks(sendChunk)
        status(message)
    }

    private fun send(event: JSONObject): Boolean {
        if (closed || !allowed() || channel.state() != DataChannel.State.OPEN) return false
        val data = event.toString().toByteArray(Charsets.UTF_8)
        return channel.send(DataChannel.Buffer(ByteBuffer.wrap(data), false))
    }

    fun close() {
        if (closed) return
        incoming?.let { doneIncoming(it, accepted = false, notify = false) }
        if (outgoing != null) doneOutgoing("剪贴板图片通道已关闭")
        closed = true
        peerReady = false
        stopHelloRetry()
        // Staged-file callbacks must still run to remove any unpublished cache entry.
        worker.shutdownNow()
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
    }

    private fun publish(action: () -> Unit) { main.post { if (!closed) action() } }

    companion object {
        private const val maxWireMessage = clipboardImageChunkSize + 200
        private const val offerIntervalMs = 2_000L
        private val idPattern = Regex("[A-Za-z0-9_-]{22}")
        private val chunkPattern = Regex("[A-Za-z0-9+/]*={0,2}")
        private fun packet(type: String, id: String) = JSONObject().put("type", type).put("id", id)
        private fun hello() = JSONObject().put("type", "image-hello").put("version", 1)
    }
}
