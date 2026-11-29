package app.ownremote.client

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import org.json.JSONObject
import org.webrtc.DataChannel
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

internal data class TcpMappingEntry(val id: String, val name: String)
internal data class TcpMappingState(
    val entries: List<TcpMappingEntry> = emptyList(),
    val listeners: Map<String, Int> = emptyMap(),
    val activeStreams: Int = 0,
)

internal class TcpMappingClient(
    private val channel: DataChannel,
    private val allowed: () -> Boolean,
    private val onState: (TcpMappingState) -> Unit,
    private val onChannelState: ((DataChannel.State) -> Unit)? = null,
) {
    private val main = Handler(Looper.getMainLooper())
    private val random = SecureRandom()
    private val ioPool = Executors.newCachedThreadPool()
    private val closed = AtomicBoolean(false)
    private val listeners = ConcurrentHashMap<String, ListenerRecord>()
    private val streams = ConcurrentHashMap<String, StreamRecord>()
    @Volatile private var epoch: String? = null
    @Volatile private var entries: List<TcpMappingEntry> = emptyList()
    private var lastHelloAt = 0L

    private class ListenerRecord(val id: String, val server: ServerSocket, val port: Int)

    private class StreamRecord(
        val id: String,
        val mappingId: String,
        val socket: Socket,
        val input: InputStream,
        val output: OutputStream,
    ) {
        @Volatile var ready = false
        @Volatile var localEnd = false
        @Volatile var remoteEnd = false
        @Volatile var endSent = false
        val sendCredit = AtomicInteger(INITIAL_CREDIT)
        val writeQueue = LinkedBlockingQueue<ByteArray>(INITIAL_CREDIT + 2)
        val closed = AtomicBoolean(false)
    }

    init {
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() {
                main.post {
                    if (closed.get()) return@post
                    val state = channel.state()
                    onChannelState?.invoke(state)
                    if (state == DataChannel.State.OPEN) refresh()
                    else if (state == DataChannel.State.CLOSED) close()
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val size = buffer.data.remaining()
                if (buffer.binary || size !in 2..WIRE_LIMIT) return
                val bytes = ByteArray(size).also { buffer.data.get(it) }
                main.post { if (!closed.get()) receive(bytes.toString(Charsets.UTF_8)) }
            }
        })
    }

    fun currentState(): TcpMappingState = TcpMappingState(
        entries = entries,
        listeners = listeners.mapValues { it.value.port },
        activeStreams = streams.size,
    )

    fun channelState(): DataChannel.State = channel.state()

    fun isAvailable(): Boolean = !closed.get() && allowed() && channel.state() == DataChannel.State.OPEN

    fun refresh() {
        if (closed.get()) return
        if (!isAvailable()) {
            resetTransport()
            return
        }
        val now = SystemClock.elapsedRealtime()
        if (epoch == null && now - lastHelloAt >= 1_500L) {
            lastHelloAt = now
            sendRaw(JSONObject().put("v", 1).put("type", "hello"))
        }
    }

    fun startListener(mappingId: String, requestedPort: Int = 0): Int? {
        if (!isAvailable() || epoch == null || !ID_PATTERN.matches(mappingId) ||
            requestedPort !in 0..65535 || entries.none { it.id == mappingId } ||
            listeners.containsKey(mappingId) || listeners.size >= MAPPING_LIMIT) return null
        val loopback = InetAddress.getByName("127.0.0.1")
        val server = runCatching { ServerSocket(requestedPort, 12, loopback) }.getOrNull() ?: return null
        val boundPort = server.localPort
        val record = ListenerRecord(mappingId, server, boundPort)
        listeners[mappingId] = record
        ioPool.execute { acceptLoop(record) }
        notifyState()
        return boundPort
    }

    fun stopListener(mappingId: String) {
        val record = listeners.remove(mappingId) ?: return
        runCatching { record.server.close() }
        for (stream in streams.values) {
            if (stream.mappingId == mappingId) terminate(stream, notify = true)
        }
        notifyState()
    }

    private fun acceptLoop(record: ListenerRecord) {
        while (!closed.get() && listeners[record.id] === record) {
            val socket = runCatching { record.server.accept() }.getOrNull() ?: break
            if (!isAvailable() || streams.size >= STREAM_LIMIT) {
                runCatching { socket.close() }
                continue
            }
            val remoteAddr = socket.inetAddress?.hostAddress
            if (remoteAddr != "127.0.0.1") {
                runCatching { socket.close() }
                continue
            }
            runCatching { socket.soTimeout = IDLE_MS }
            val streamId = randomHex16()
            val stream = runCatching {
                StreamRecord(streamId, record.id, socket, socket.getInputStream(), socket.getOutputStream())
            }.getOrNull()
            if (stream == null) {
                runCatching { socket.close() }
                continue
            }
            streams[streamId] = stream
            notifyState()
            if (!emit("open", JSONObject().put("stream", streamId).put("mapping", record.id))) {
                terminate(stream, notify = false)
            } else {
                main.postDelayed({
                    if (!stream.ready && streams[streamId] === stream) terminate(stream, notify = true)
                }, 8_000L)
            }
        }
    }

    private fun receive(text: String) {
        if (!isAvailable()) return
        val frame = runCatching { JSONObject(text) }.getOrNull() ?: return close()
        if (frame.optInt("v", 0) != 1) return close()
        val type = frame.optString("type", "")
        val frameEpoch = frame.optString("epoch", "")
        if (!ID_PATTERN.matches(frameEpoch)) return close()
        if (type == "catalog") {
            val list = frame.optJSONArray("entries") ?: return close()
            if (list.length() > MAPPING_LIMIT) return close()
            val parsed = ArrayList<TcpMappingEntry>(list.length())
            val seen = HashSet<String>()
            for (i in 0 until list.length()) {
                val item = list.optJSONObject(i) ?: return close()
                val id = item.optString("id", "")
                val name = item.optString("name", "").trim()
                if (!ID_PATTERN.matches(id) || name.isEmpty() || name.length > 64 || !seen.add(id)) return close()
                parsed.add(TcpMappingEntry(id, name))
            }
            if (epoch != frameEpoch) resetTransport()
            epoch = frameEpoch
            entries = parsed
            val validIds = parsed.mapTo(HashSet()) { it.id }
            for (id in listeners.keys.toList()) {
                if (id !in validIds) stopListener(id)
            }
            notifyState()
            return
        }
        if (frameEpoch != epoch) return
        val streamId = frame.optString("stream", "")
        if (!ID_PATTERN.matches(streamId)) return close()
        val stream = streams[streamId] ?: return
        when (type) {
            "opened" -> {
                if (stream.ready) return close()
                stream.ready = true
                ioPool.execute { readLoop(stream) }
                ioPool.execute { writeLoop(stream) }
            }
            "data" -> {
                if (!stream.ready || stream.remoteEnd) return close()
                val encoded = frame.optString("bytes", "")
                if (encoded.isEmpty() || encoded.length > ((CHUNK_BYTES + 2) / 3) * 4) return close()
                val raw = runCatching { Base64.decode(encoded, Base64.NO_WRAP) }.getOrNull() ?: return close()
                if (raw.isEmpty() || raw.size > CHUNK_BYTES) return close()
                if (!stream.writeQueue.offer(raw)) terminate(stream, notify = true)
            }
            "credit" -> {
                if (!stream.ready || stream.sendCredit.get() >= INITIAL_CREDIT) return close()
                stream.sendCredit.incrementAndGet()
            }
            "end" -> {
                if (!stream.ready || stream.remoteEnd) return close()
                stream.remoteEnd = true
                stream.writeQueue.offer(END_SENTINEL)
            }
            "close" -> terminate(stream, notify = false)
            else -> close()
        }
    }

    private fun readLoop(stream: StreamRecord) {
        val buf = ByteArray(CHUNK_BYTES)
        try {
            while (!closed.get() && !stream.closed.get() && isAvailable()) {
                if (stream.sendCredit.get() <= 0 || channel.bufferedAmount() > 192 * 1024) {
                    Thread.sleep(10)
                    continue
                }
                val count = stream.input.read(buf)
                if (count == -1) {
                    stream.localEnd = true
                    if (!stream.endSent) {
                        stream.endSent = true
                        emit("end", JSONObject().put("stream", stream.id))
                    }
                    break
                }
                if (count > 0) {
                    stream.sendCredit.decrementAndGet()
                    val encoded = Base64.encodeToString(buf, 0, count, Base64.NO_WRAP)
                    if (!emit("data", JSONObject().put("stream", stream.id).put("bytes", encoded))) {
                        terminate(stream, notify = false)
                        break
                    }
                }
            }
        } catch (_: Exception) {
            terminate(stream, notify = true)
        }
    }

    private fun writeLoop(stream: StreamRecord) {
        try {
            while (!closed.get() && !stream.closed.get()) {
                val chunk = stream.writeQueue.take()
                if (chunk === END_SENTINEL) {
                    runCatching { stream.socket.shutdownOutput() }
                    if (stream.localEnd) terminate(stream, notify = false)
                    break
                }
                stream.output.write(chunk)
                stream.output.flush()
                emit("credit", JSONObject().put("stream", stream.id))
            }
        } catch (_: Exception) {
            terminate(stream, notify = true)
        }
    }

    private fun terminate(stream: StreamRecord, notify: Boolean) {
        if (!stream.closed.compareAndSet(false, true)) return
        streams.remove(stream.id, stream)
        stream.writeQueue.offer(END_SENTINEL)
        runCatching { stream.socket.close() }
        if (notify) emit("close", JSONObject().put("stream", stream.id))
        notifyState()
    }

    private fun resetTransport() {
        for (stream in streams.values.toList()) terminate(stream, notify = false)
        for (id in listeners.keys.toList()) stopListener(id)
        epoch = null
        entries = emptyList()
        notifyState()
    }

    private fun emit(type: String, fields: JSONObject): Boolean {
        val currentEpoch = epoch ?: return false
        if (!isAvailable()) return false
        fields.put("type", type).put("v", 1).put("epoch", currentEpoch)
        return sendRaw(fields)
    }

    private fun sendRaw(packet: JSONObject): Boolean {
        if (closed.get() || channel.state() != DataChannel.State.OPEN) return false
        val bytes = packet.toString().toByteArray(Charsets.UTF_8)
        return runCatching { channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false)) }.getOrDefault(false)
    }

    private fun notifyState() {
        val snapshot = currentState()
        main.post { onState(snapshot) }
    }

    private fun randomHex16(): String {
        val bytes = ByteArray(16)
        random.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        resetTransport()
        runCatching { channel.unregisterObserver() }
        runCatching { channel.close() }
        ioPool.shutdownNow()
    }

    companion object {
        private val ID_PATTERN = Regex("^[a-f0-9]{32}$")
        private const val MAPPING_LIMIT = 8
        private const val STREAM_LIMIT = 12
        private const val CHUNK_BYTES = 12 * 1024
        private const val INITIAL_CREDIT = 4
        private const val WIRE_LIMIT = 17 * 1024
        private const val IDLE_MS = 120_000
        private val END_SENTINEL = ByteArray(0)
    }
}
