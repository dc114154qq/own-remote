package app.ownremote.client

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.webrtc.DataChannel
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

internal const val androidShareAudioLabel = "share-audio-v1"
private const val sampleRate = 24_000
private const val pcmBytes = 960
private const val packetBytes = pcmBytes + 4
private const val packetsBuffered = 6

internal class AndroidShareAudioSender(
    private val channel: DataChannel,
    private val projection: MediaProjection,
    private val failed: () -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val closed = AtomicBoolean()
    private val pending = AtomicBoolean()
    @Volatile var allowed = false
    @Volatile private var recorder: AudioRecord? = null

    fun start() {
        if (Build.VERSION.SDK_INT < 29) return
        Thread({
            val record = runCatching {
                val configuration = AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .build()
                val mono = AudioFormat.CHANNEL_IN_MONO
                val encoding = AudioFormat.ENCODING_PCM_16BIT
                val minimum = AudioRecord.getMinBufferSize(sampleRate, mono, encoding)
                AudioRecord.Builder().setAudioPlaybackCaptureConfig(configuration)
                    .setAudioFormat(AudioFormat.Builder().setSampleRate(sampleRate).setChannelMask(mono).setEncoding(encoding).build())
                    .setBufferSizeInBytes(maxOf(pcmBytes * 4, minimum)).build()
            }.getOrNull()
            if (record == null) {
                main.post { if (!closed.get()) failed() }
                return@Thread
            }
            recorder = record
            try {
                if (closed.get()) return@Thread
                record.startRecording()
                val payload = ByteArray(pcmBytes)
                var sequence = 0
                var filled = 0
                while (!closed.get()) {
                    val result = record.read(payload, filled, payload.size - filled)
                    if (result <= 0) break
                    filled += result
                    if (filled != payload.size) continue
                    filled = 0
                    val number = sequence++
                    if (!allowed || !pending.compareAndSet(false, true)) continue
                    val packet = ByteBuffer.allocate(packetBytes).order(ByteOrder.LITTLE_ENDIAN).putInt(number).put(payload)
                    packet.flip()
                    main.post {
                        pending.set(false)
                        if (!closed.get() && allowed && channel.state() == DataChannel.State.OPEN &&
                            channel.bufferedAmount() <= packetBytes * packetsBuffered) channel.send(DataChannel.Buffer(packet, true))
                    }
                }
            } catch (_: Exception) {
                // Audio remains optional when a device or app refuses playback capture.
            } finally {
                recorder = null
                runCatching { record.stop() }
                record.release()
                main.post { if (!closed.get()) failed() }
            }
        }, "android-share-playback").start()
    }

    fun close() {
        allowed = false
        closed.set(true)
        recorder?.let { runCatching { it.stop() } }
    }
}

internal class AndroidShareAudioReceiver {
    private val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
    private val pending = AtomicInteger()
    @Volatile private var closed = false
    @Volatile var allowed = false
    private var player: AudioTrack? = null
    private var sequence: Int? = null

    fun receive(buffer: DataChannel.Buffer) {
        if (closed || !allowed || !buffer.binary || buffer.data.remaining() != packetBytes) return
        if (pending.incrementAndGet() > packetsBuffered) {
            pending.decrementAndGet()
            return
        }
        val data = ByteArray(packetBytes)
        buffer.data.get(data)
        try {
            worker.execute {
                try {
                    if (closed || !allowed) {
                        reset()
                        return@execute
                    }
                    val seq = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).int
                    if (sequence?.let { Integer.compareUnsigned(seq, it) <= 0 } == true) return@execute
                    sequence = seq
                    val track = player ?: open() ?: return@execute
                    track.write(data, 4, pcmBytes, AudioTrack.WRITE_NON_BLOCKING)
                } finally {
                    pending.decrementAndGet()
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            pending.decrementAndGet()
        }
    }

    private fun open(): AudioTrack? = runCatching {
        val encoding = AudioFormat.ENCODING_PCM_16BIT
        val mono = AudioFormat.CHANNEL_OUT_MONO
        val track = AudioTrack.Builder().setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(sampleRate).setChannelMask(mono).setEncoding(encoding).build())
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(maxOf(pcmBytes * 3, AudioTrack.getMinBufferSize(sampleRate, mono, encoding))).build()
        player = track
        track.play()
        track
    }.getOrElse { reset(); null }

    fun setPlayback(enabled: Boolean) {
        if (closed || allowed == enabled) return
        allowed = enabled
        if (!enabled) worker.execute { reset() }
    }

    private fun reset() {
        player?.let { runCatching { it.pause(); it.flush() }; it.release() }
        player = null
        sequence = null
    }

    fun close() {
        if (closed) return
        closed = true
        allowed = false
        worker.execute { reset() }
        worker.shutdown()
    }
}
