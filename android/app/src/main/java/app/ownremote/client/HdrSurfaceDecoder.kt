package app.ownremote.client

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.view.Display
import android.view.Surface
import org.webrtc.EncodedImage
import org.webrtc.VideoCodecStatus
import org.webrtc.VideoDecoder
import java.util.concurrent.atomic.AtomicInteger

internal fun main10HdrDecoder(display: Display?): String? {
    if (display?.hdrCapabilities?.supportedHdrTypes?.contains(Display.HdrCapabilities.HDR_TYPE_HDR10) != true) return null
    return runCatching {
        MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.firstOrNull { codec ->
            !codec.isEncoder && (Build.VERSION.SDK_INT < 29 || codec.isHardwareAccelerated) &&
                runCatching {
                    codec.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_HEVC).profileLevels.any {
                        it.profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10 ||
                            it.profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10
                    }
                }.getOrDefault(false)
        }?.name
    }.getOrNull()
}

internal fun main10HdrMaxHeight(name: String): Int = runCatching {
    val caps = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.first { it.name == name }
        .getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_HEVC).videoCapabilities
    when {
        caps.areSizeAndRateSupported(3840, 2160, 60.0) -> 2160
        caps.areSizeAndRateSupported(2560, 1440, 60.0) -> 1440
        else -> 1080
    }
}.getOrDefault(1080)

// The codec renders directly to the display surface, preserving HDR through Android's compositor.
internal class HdrSurfaceDecoder(
    private val name: String,
    private val surface: Surface,
    private val canPresent: () -> Boolean,
    private val presented: (Int, Int) -> Unit,
    private val failed: () -> Unit,
) : VideoDecoder {
    private data class Sample(val bytes: ByteArray, val timeUs: Long, val keyframe: Boolean)

    private val thread = HandlerThread("OwnRemote HDR decoder").apply { start() }
    private val handler = Handler(thread.looper)
    private val pending = ArrayDeque<Sample>()
    private val inputs = ArrayDeque<Int>()
    private val queued = AtomicInteger()
    private var codec: MediaCodec? = null
    private var hdrOutput = false
    private var width = 0
    private var height = 0
    @Volatile private var released = false
    @Volatile private var needsKeyframe = true
    @Volatile private var error = false

    override fun initDecode(settings: VideoDecoder.Settings, callback: VideoDecoder.Callback): VideoCodecStatus =
        if (surface.isValid && !released) VideoCodecStatus.OK else VideoCodecStatus.ERROR

    // WebRTC's JNI wrapper may pass null for the unused decode metadata.
    override fun decode(frame: EncodedImage, info: VideoDecoder.DecodeInfo?): VideoCodecStatus {
        if (released || error) return VideoCodecStatus.ERROR
        val keyframe = frame.frameType == EncodedImage.FrameType.VideoFrameKey
        if (needsKeyframe && !keyframe) return VideoCodecStatus.ERROR
        if (queued.incrementAndGet() > maxQueue) {
            queued.decrementAndGet()
            needsKeyframe = true
            return VideoCodecStatus.ERROR
        }
        val data = frame.buffer.duplicate()
        if (data.remaining() !in 1..maxAccessUnit) {
            queued.decrementAndGet()
            needsKeyframe = true
            return VideoCodecStatus.ERROR
        }
        val sample = Sample(ByteArray(data.remaining()).also { data.get(it) }, frame.captureTimeNs / 1000, keyframe)
        val sampleWidth = frame.encodedWidth
        val sampleHeight = frame.encodedHeight
        if (keyframe) needsKeyframe = false
        if (!handler.post {
                if (released || error) return@post
                try {
                    if (codec == null) open(sampleWidth, sampleHeight)
                    if (sample.keyframe && pending.size >= maxQueue - 1) {
                        queued.addAndGet(-pending.size)
                        pending.clear()
                    }
                    pending.addLast(sample)
                    submit()
                } catch (_: RuntimeException) {
                    reportError()
                } catch (_: java.io.IOException) {
                    reportError()
                }
            }) {
            queued.decrementAndGet()
            return VideoCodecStatus.ERROR
        }
        return VideoCodecStatus.OK
    }

    private fun open(encodedWidth: Int, encodedHeight: Int) {
        width = encodedWidth.takeIf { it in 2..3840 } ?: 1920
        height = encodedHeight.takeIf { it in 2..3840 } ?: 1080
        val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_HEVC, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT2020)
            setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_ST2084)
            setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, maxAccessUnit)
        }
        val decoder = MediaCodec.createByCodecName(name)
        codec = decoder
        decoder.setCallback(object : MediaCodec.Callback() {
            override fun onInputBufferAvailable(codec: MediaCodec, index: Int) {
                if (released || error) return
                inputs.addLast(index)
                try { submit() } catch (_: RuntimeException) { reportError() }
            }

            override fun onOutputBufferAvailable(codec: MediaCodec, index: Int, info: MediaCodec.BufferInfo) {
                if (released || error) return
                try {
                    codec.releaseOutputBuffer(index, hdrOutput && canPresent() && info.size > 0)
                } catch (_: RuntimeException) {
                    reportError()
                }
            }

            override fun onOutputFormatChanged(codec: MediaCodec, format: MediaFormat) {
                if (released || error) return
                hdrOutput = format.colorValue(MediaFormat.KEY_COLOR_STANDARD) == MediaFormat.COLOR_STANDARD_BT2020 &&
                    format.colorValue(MediaFormat.KEY_COLOR_TRANSFER) == MediaFormat.COLOR_TRANSFER_ST2084 &&
                    format.colorValue(MediaFormat.KEY_COLOR_RANGE) == MediaFormat.COLOR_RANGE_LIMITED
                width = format.colorValue(MediaFormat.KEY_WIDTH) ?: width
                height = format.colorValue(MediaFormat.KEY_HEIGHT) ?: height
                if (!hdrOutput) reportError()
            }

            override fun onError(codec: MediaCodec, failure: MediaCodec.CodecException) = reportError()
        }, handler)
        decoder.setOnFrameRenderedListener({ _, _, _ ->
            if (!released && !error && hdrOutput && canPresent()) presented(width, height)
        }, handler)
        decoder.configure(format, surface, null, 0)
        decoder.start()
        if (Build.VERSION.SDK_INT >= 30) {
            runCatching { decoder.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_LOW_LATENCY, 1) }) }
        }
    }

    private fun MediaFormat.colorValue(key: String): Int? =
        if (containsKey(key)) getInteger(key) else null

    private fun submit() {
        val decoder = codec ?: return
        while (pending.isNotEmpty() && inputs.isNotEmpty()) {
            val index = inputs.removeFirst()
            val sample = pending.removeFirst()
            queued.decrementAndGet()
            val input = checkNotNull(decoder.getInputBuffer(index))
            check(input.remaining() >= sample.bytes.size)
            input.put(sample.bytes)
            decoder.queueInputBuffer(index, 0, sample.bytes.size, sample.timeUs, 0)
        }
    }

    private fun reportError() {
        if (released || error) return
        error = true
        failed()
    }

    override fun release(): VideoCodecStatus {
        if (released) return VideoCodecStatus.OK
        released = true
        handler.post {
            pending.clear()
            inputs.clear()
            runCatching { codec?.stop() }
            runCatching { codec?.release() }
            codec = null
            thread.quitSafely()
        }
        return VideoCodecStatus.OK
    }

    override fun getImplementationName(): String = name

    companion object {
        private const val maxAccessUnit = 4 * 1024 * 1024
        private const val maxQueue = 3
    }
}
