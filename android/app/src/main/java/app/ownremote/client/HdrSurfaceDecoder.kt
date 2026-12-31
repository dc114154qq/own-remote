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

private val avcHardware by lazy {
    if (Build.VERSION.SDK_INT < 29) null else runCatching {
        MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.firstNotNullOfOrNull { codec ->
            if (codec.isEncoder || !codec.isHardwareAccelerated) return@firstNotNullOfOrNull null
            runCatching {
                val caps = codec.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC)
                if (caps.maxSupportedInstances >= 2 && caps.profileLevels.any {
                        it.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh
                    }) codec.name to caps.videoCapabilities else null
            }.getOrNull()
        }
    }.getOrNull()
}

internal fun avcLimit(quality: VideoQuality): Int? {
    if (quality.hdr || quality.chroma444) return null
    val caps = avcHardware?.second ?: return null
    return nativeVideoHeight(quality, false) { w, h, fps ->
        caps.areSizeAndRateSupported(w, h, fps.toDouble())
    }
}

internal fun directAvcDecoder(quality: VideoQuality): String? =
    avcLimit(quality)?.let { avcHardware?.first }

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

internal fun main10HdrMaxHeight(name: String, quality: VideoQuality): Int = runCatching {
    val caps = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.first { it.name == name }
        .getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_HEVC).videoCapabilities ?: return@runCatching 1080
    nativeVideoHeight(quality, true) { width, height, fps ->
        caps.areSizeAndRateSupported(width, height, fps.toDouble())
    } ?: 720
}.getOrDefault(1080)

// MediaCodec may deliver old display callbacks after a switch or reuse the same capture timestamp.
internal class HdrFrameTimeline {
    private var lastUs = 0L
    private var firstUs = Long.MAX_VALUE
    private var generation = -1

    fun submit(captureUs: Long, keyframe: Boolean, source: Int): Long {
        lastUs = maxOf(lastUs + 1, captureUs)
        if (keyframe && generation != source) {
            generation = source
            firstUs = lastUs
        }
        return lastUs
    }

    fun rendered(timeUs: Long, source: Int) = source == generation && timeUs in firstUs..lastUs
}

internal fun validHdrFrameSize(width: Int, height: Int): Boolean =
    width in 2..3840 && height in 2..3840 && width % 2 == 0 && height % 2 == 0 && minOf(width, height) <= 2160

// The codec renders directly to the display surface, preserving HDR through Android's compositor.
internal class HdrSurfaceDecoder(
    private val name: String,
    private val avc: Boolean,
    private val surface: Surface,
    private val canPresent: () -> Boolean,
    private val sourceGeneration: AtomicInteger,
    private val presented: (Int, Int, Int) -> Unit,
    private val failed: () -> Unit,
) : VideoDecoder {
    private data class Sample(val bytes: ByteArray, val timeUs: Long, val keyframe: Boolean, val generation: Int)

    private val thread = HandlerThread("OwnRemote HDR decoder").apply { start() }
    private val handler = Handler(thread.looper)
    private val pending = ArrayDeque<Sample>()
    private val inputs = ArrayDeque<Int>()
    private val queued = AtomicInteger()
    private var codec: MediaCodec? = null
    private var validOutput = false
    private var prepared = false
    private val timeline = HdrFrameTimeline()
    private var width = 0
    private var height = 0
    @Volatile private var released = false
    @Volatile private var needsKeyframe = true
    @Volatile private var error = false

    // Queue configuration on the codec thread during ICE, ahead of the first keyframe.
    fun prepare(width: Int, height: Int) {
        handler.post {
            if (released || !surface.isValid) return@post
            try {
                open(width, height)
                prepared = true
            } catch (_: Exception) {
                resetCodec()
            }
        }
    }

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
        val sample = Sample(ByteArray(data.remaining()).also { data.get(it) }, frame.captureTimeNs / 1000, keyframe, sourceGeneration.get())
        val sampleWidth = frame.encodedWidth
        val sampleHeight = frame.encodedHeight
        if (keyframe) needsKeyframe = false
        if (!handler.post {
                if (released || error) return@post
                try {
                    if (prepared && validHdrFrameSize(sampleWidth, sampleHeight) &&
                        (sampleWidth != width || sampleHeight != height)) resetCodec()
                    prepared = false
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
        val mime = if (avc) MediaFormat.MIMETYPE_VIDEO_AVC else MediaFormat.MIMETYPE_VIDEO_HEVC
        val format = MediaFormat.createVideoFormat(mime, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_STANDARD, if (avc) MediaFormat.COLOR_STANDARD_BT709 else MediaFormat.COLOR_STANDARD_BT2020)
            setInteger(MediaFormat.KEY_COLOR_TRANSFER, if (avc) MediaFormat.COLOR_TRANSFER_SDR_VIDEO else MediaFormat.COLOR_TRANSFER_ST2084)
            setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, maxAccessUnit)
        }
        val decoder = MediaCodec.createByCodecName(name)
        codec = decoder
        decoder.setCallback(object : MediaCodec.Callback() {
            override fun onInputBufferAvailable(codec: MediaCodec, index: Int) {
                if (released || error || codec !== this@HdrSurfaceDecoder.codec) return
                inputs.addLast(index)
                try { submit() } catch (_: RuntimeException) { reportError() }
            }

            override fun onOutputBufferAvailable(codec: MediaCodec, index: Int, info: MediaCodec.BufferInfo) {
                if (released || error || codec !== this@HdrSurfaceDecoder.codec) return
                try {
                    codec.releaseOutputBuffer(index, validOutput && canPresent() && info.size > 0)
                } catch (_: RuntimeException) {
                    reportError()
                }
            }

            override fun onOutputFormatChanged(codec: MediaCodec, format: MediaFormat) {
                if (released || error || codec !== this@HdrSurfaceDecoder.codec) return
                val standard = format.colorValue(MediaFormat.KEY_COLOR_STANDARD)
                val transfer = format.colorValue(MediaFormat.KEY_COLOR_TRANSFER)
                val range = format.colorValue(MediaFormat.KEY_COLOR_RANGE)
                validOutput = if (avc) {
                    standard == MediaFormat.COLOR_STANDARD_BT709 && transfer == MediaFormat.COLOR_TRANSFER_SDR_VIDEO &&
                        range == MediaFormat.COLOR_RANGE_LIMITED
                } else {
                    standard == MediaFormat.COLOR_STANDARD_BT2020 && transfer == MediaFormat.COLOR_TRANSFER_ST2084 &&
                        range == MediaFormat.COLOR_RANGE_LIMITED
                }
                width = format.colorValue(MediaFormat.KEY_WIDTH) ?: width
                height = format.colorValue(MediaFormat.KEY_HEIGHT) ?: height
                if (!validOutput) {
                    if (prepared) resetCodec() else reportError()
                }
            }

            override fun onError(codec: MediaCodec, failure: MediaCodec.CodecException) {
                if (codec !== this@HdrSurfaceDecoder.codec || released) return
                if (prepared) resetCodec() else reportError()
            }
        }, handler)
        decoder.setOnFrameRenderedListener({ _, timeUs, _ ->
            val source = sourceGeneration.get()
            if (decoder === codec && !released && !error && validOutput && canPresent() && timeline.rendered(timeUs, source)) {
                presented(width, height, source)
            }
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
            val timeUs = timeline.submit(sample.timeUs, sample.keyframe, sample.generation)
            decoder.queueInputBuffer(index, 0, sample.bytes.size, timeUs, 0)
        }
    }

    private fun reportError() {
        if (released || error) return
        error = true
        failed()
    }

    private fun resetCodec() {
        val current = codec
        codec = null
        prepared = false
        validOutput = false
        inputs.clear()
        runCatching { current?.stop() }
        runCatching { current?.release() }
    }

    override fun release(): VideoCodecStatus {
        if (released) return VideoCodecStatus.OK
        released = true
        handler.post {
            pending.clear()
            resetCodec()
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
