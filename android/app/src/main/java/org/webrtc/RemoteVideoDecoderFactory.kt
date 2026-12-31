package org.webrtc

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaCrypto
import android.media.MediaFormat
import android.opengl.GLES20
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Surface
import java.io.IOException
import java.nio.ByteBuffer
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicReference

// The pinned WebRTC SDK exposes its MediaCodec wrapper seam within this package.
internal class RemoteVideoDecoderFactory(private val eglContext: EglBase.Context) : VideoDecoderFactory {
    private val stock = DefaultVideoDecoderFactory(eglContext)
    private val hardware = HardwareVideoDecoderFactory(eglContext)
    private val software = SoftwareVideoDecoderFactory()
    private val platformSoftware = PlatformSoftwareVideoDecoderFactory(eglContext)
    private val glRenderer: String? by lazy { probeGlRenderer(eglContext) }

    private data class PreparedCodec(val name: String, val instance: DecoderInstance)
    private val pending = AtomicReference<CompletableFuture<PreparedCodec?>?>()

    // Allocate only. WebRTC supplies the actual Surface and stream dimensions later.
    fun prepareH264() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        val ticket = CompletableFuture<PreparedCodec?>()
        if (!pending.compareAndSet(null, ticket)) return
        CompletableFuture.runAsync {
            val prepared = runCatching {
                val info = hardware.supportedCodecs.firstOrNull { it.name == "H264" } ?: return@runCatching null
                val name = hardware.createDecoder(info)?.implementationName ?: return@runCatching null
                if (lowLatencyColorFormat(name, "video/avc") == null || pending.get() !== ticket) return@runCatching null
                PreparedCodec(name, createVendorCodec(name))
            }.getOrNull()
            ticket.complete(prepared)
        }
    }

    // Exactly one caller owns the ticket. Never block a decode thread on cold initialization.
    private fun takePrepared(name: String?): DecoderInstance? {
        val ticket = pending.getAndSet(null) ?: return null
        val ready = ticket.getNow(null)
        if (ready != null && ready.name == name) return ready.instance
        ticket.thenAcceptAsync { it?.instance?.wrapper?.release() }
        return null
    }

    fun discardPrepared() { takePrepared(null) }

    override fun getSupportedCodecs(): Array<VideoCodecInfo> = stock.supportedCodecs

    override fun createDecoder(info: VideoCodecInfo): VideoDecoder? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return stock.createDecoder(info)
        val selected = hardware.createDecoder(info) ?: return stock.createDecoder(info)
        val type = VideoCodecMimeType.valueOf(info.name)
        val color = lowLatencyColorFormat(selected.implementationName, type.mimeType())
            ?: return stock.createDecoder(info)
        val wrappers = MediaCodecWrapperFactoryImpl()
        val preferredSetup = AtomicReference(DecoderSetup.VENDOR_LOW_LATENCY)
        val tunedWrappers = MediaCodecWrapperFactory { name ->
            if (preferredSetup.get() != DecoderSetup.STANDARD) {
                LowLatencyMediaCodec(
                    name = name,
                    preferredSetup = preferredSetup,
                    glRendererProvider = { glRenderer },
                    createCodec = { setup ->
                        if (setup == DecoderSetup.VENDOR_LOW_LATENCY) takePrepared(name) ?: createVendorCodec(name)
                        else DecoderInstance(wrappers.createByCodecName(name), emptyList())
                    },
                )
            } else wrappers.createByCodecName(name)
        }
        val primary = AndroidVideoDecoder(tunedWrappers, selected.implementationName, type, color, eglContext)
        val fallback = software.createDecoder(info) ?: platformSoftware.createDecoder(info)
        return if (fallback == null) primary else VideoDecoderFallback(fallback, primary)
    }

    private fun lowLatencyColorFormat(name: String, mime: String): Int? {
        // Query the same codec by name so feature support cannot reorder advertised formats.
        return try {
            val caps = MediaCodecList(MediaCodecList.ALL_CODECS).codecInfos
                .firstOrNull { !it.isEncoder && it.name == name }
                ?.getCapabilitiesForType(mime) ?: return null
            if (!caps.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)) return null
            MediaCodecUtils.selectColorFormat(MediaCodecUtils.DECODER_COLOR_FORMATS, caps)
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: IllegalStateException) {
            null
        }
    }

    private fun createVendorCodec(name: String): DecoderInstance {
        val codec = MediaCodec.createByCodecName(name)
        val supported = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try { codec.supportedVendorParameters } catch (_: RuntimeException) { emptyList() }
        } else emptyList()
        return DecoderInstance(AndroidMediaCodecWrapper(codec), supported)
    }

    private fun probeGlRenderer(sharedContext: EglBase.Context): String? {
        var probe: EglBase? = null
        return try {
            probe = EglBase.create(sharedContext, EglBase.CONFIG_PLAIN)
            probe.createDummyPbufferSurface()
            probe.makeCurrent()
            GLES20.glGetString(GLES20.GL_RENDERER)?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        } finally {
            try { probe?.detachCurrent() } catch (_: Throwable) {}
            try { probe?.release() } catch (_: Throwable) {}
        }
    }
}

private class AndroidMediaCodecWrapper(private val codec: MediaCodec) : MediaCodecWrapper {
    override fun configure(format: MediaFormat, surface: Surface?, crypto: MediaCrypto?, flags: Int) =
        codec.configure(format, surface, crypto, flags)
    override fun start() = codec.start()
    override fun flush() = codec.flush()
    override fun stop() = codec.stop()
    override fun release() = codec.release()
    override fun dequeueInputBuffer(timeoutUs: Long) = codec.dequeueInputBuffer(timeoutUs)
    override fun queueInputBuffer(index: Int, offset: Int, size: Int, pts: Long, flags: Int) =
        codec.queueInputBuffer(index, offset, size, pts, flags)
    override fun dequeueOutputBuffer(info: MediaCodec.BufferInfo, timeoutUs: Long) = codec.dequeueOutputBuffer(info, timeoutUs)
    override fun releaseOutputBuffer(index: Int, render: Boolean) = codec.releaseOutputBuffer(index, render)
    override fun getInputFormat(): MediaFormat = codec.inputFormat
    override fun getOutputFormat(): MediaFormat = codec.outputFormat
    override fun getOutputFormat(index: Int): MediaFormat = codec.getOutputFormat(index)
    override fun getInputBuffer(index: Int): ByteBuffer? = codec.getInputBuffer(index)
    override fun getOutputBuffer(index: Int): ByteBuffer? = codec.getOutputBuffer(index)
    override fun createInputSurface(): Surface = codec.createInputSurface()
    override fun setParameters(parameters: Bundle) = codec.setParameters(parameters)
    override fun getCodecInfo(): MediaCodecInfo = codec.codecInfo
}

internal enum class DecoderSetup {
    VENDOR_LOW_LATENCY, ANDROID_LOW_LATENCY, STANDARD;

    fun fallback(): DecoderSetup? = when (this) {
        VENDOR_LOW_LATENCY -> ANDROID_LOW_LATENCY
        ANDROID_LOW_LATENCY -> STANDARD
        STANDARD -> null
    }
}

internal data class DecoderInstance(val wrapper: MediaCodecWrapper, val vendorParameters: List<String>)

// Verified against UU Remote 4.49.0 libstreamer.so (0xeaa4d0-0xeabea0).
internal object LowLatencyDecoderRules {
    const val KEY_LOW_LATENCY = "low-latency"
    const val KEY_VDEC_LOW_LATENCY = "vdec-lowlatency"
    const val KEY_PRIORITY = "priority"
    const val KEY_OPERATING_RATE = "operating-rate"
    const val MAX_OPERATING_RATE = 32767 // Short.MAX_VALUE (libstreamer.so 0xeabc48)

    private val adrenoModelPattern = Regex("""adreno\D*(\d{3,4})""")
    private val operatingRateBlacklistedAdrenoModels = setOf("620", "730")

    private val vendorEnableSwitches = listOf(
        "vendor.low-latency.enable",
        // Qualcomm (libstreamer.so 0xeab824-0xeab8bc)
        "vendor.qti-ext-dec-low-latency.enable",
        "vendor.qti-ext-dec-picture-order.enable",
        "vendor.qti-ext-dec-instant-decode.enable",
        "vendor.qti-ext-dec-info-misr.disable",
        "vendor.qti-ext-dec-error-correction.conceal",
        // MediaTek (libstreamer.so 0xeab5dc-0xeab6c0)
        "vendor.mtk.vdec.low-latency.mode",
        "vendor.mtk.vdec.decode-immediately",
        "vendor.mtk.vdec.no-reorder",
        "vendor.mtk.vdec.realtime.priority",
        "vendor.mtk.vdec.force-max-freq",
        // Samsung (libstreamer.so 0xeab744-0xeab7ac)
        "vendor.rtc-ext-dec-low-latency.enable",
        "vendor.sec.dec.low-latency.enable",
        "vendor.sec.dec.output-order.enable",
        "vendor.sec.dec.realtime.enable",
        // NVIDIA (libstreamer.so 0xeab7bc-0xeab814)
        "vendor.nvidia.low-latency.enable",
        "vendor.nvidia.realtime.enable",
        "vendor.nvidia.game-streaming.enable",
        // HiSilicon (libstreamer.so 0xeab400-0xeab438)
        "vendor.hisi-ext-dec-low-latency.enable",
        "vendor.hisi-ext-dec-realtime.enable",
        // Amlogic (libstreamer.so 0xeab8c0-0xeab8dc)
        "vendor.amlogic.lowlatency.mode",
    )

    private val vendorDisableSwitches = listOf(
        // Amlogic (libstreamer.so 0xeab8e0-0xeab91c)
        "vendor.amlogic.tunnel.mode",
        "vendor.amlogic.frame-skip.enable",
    )

    private val hisiScenePairs = listOf(
        // libstreamer.so 0xeab440-0xeab478 & 0xeab3c0-0xeab3fc
        "vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req" to
            "vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-rdy",
        "vendor.hisi-ext-video-dec-avc.video-scene-for-cloud-pc-req" to
            "vendor.hisi-ext-video-dec-avc.video-scene-for-cloud-pc-rdy",
    )

    fun isOperatingRateAllowed(glRenderer: String?): Boolean {
        val normalized = glRenderer?.trim()?.lowercase(Locale.ROOT) ?: return false
        if (normalized.isEmpty()) return false
        if (!normalized.contains("adreno")) return true
        val model = adrenoModelPattern.find(normalized)?.groupValues?.getOrNull(1) ?: return true
        return model !in operatingRateBlacklistedAdrenoModels
    }

    fun formatOverrides(
        setup: DecoderSetup,
        vendorParameters: Collection<String>,
        glRenderer: String?,
    ): Map<String, Int> {
        if (setup == DecoderSetup.STANDARD) return emptyMap()
        val overrides = LinkedHashMap<String, Int>()
        overrides[KEY_LOW_LATENCY] = 1
        overrides[KEY_PRIORITY] = 0
        if (setup == DecoderSetup.VENDOR_LOW_LATENCY) {
            overrides[KEY_VDEC_LOW_LATENCY] = 1
            if (isOperatingRateAllowed(glRenderer)) {
                overrides[KEY_OPERATING_RATE] = MAX_OPERATING_RATE
            }
            if (vendorParameters.isNotEmpty()) {
                val supported = vendorParameters.toSet()
                for (parameter in vendorEnableSwitches) {
                    if (parameter in supported) overrides[parameter] = 1
                }
                for (parameter in vendorDisableSwitches) {
                    if (parameter in supported) overrides[parameter] = 0
                }
                for ((reqKey, rdyKey) in hisiScenePairs) {
                    if (reqKey in supported && rdyKey in supported) {
                        overrides[reqKey] = 1
                        overrides[rdyKey] = -1
                    }
                }
            }
        }
        return overrides
    }
}

internal class LowLatencyMediaCodec(
    private val name: String,
    private val preferredSetup: AtomicReference<DecoderSetup>,
    private val glRendererProvider: () -> String? = { null },
    private val createCodec: (DecoderSetup) -> DecoderInstance,
    private val applyOverrides: (MediaFormat, Map<String, Int>) -> MediaFormat = { base, overrides ->
        if (overrides.isEmpty()) base else MediaFormat(base).apply {
            overrides.forEach { (key, value) -> setInteger(key, value) }
        }
    },
    private val logInfo: (String) -> Unit = { message -> Log.i("UuVideoDecoder", message) },
) : MediaCodecWrapper {
    private var setup = preferredSetup.get()
    @Volatile private var instance: DecoderInstance? = createCodec(setup)
    private val codec: MediaCodecWrapper get() = checkNotNull(instance) { "MediaCodec is closed" }.wrapper
    private var configureCodec: (() -> Unit)? = null

    override fun configure(format: MediaFormat, surface: Surface?, crypto: MediaCrypto?, flags: Int) {
        configureCodec = {
            val current = checkNotNull(instance) { "MediaCodec is closed" }
            val overrides = LowLatencyDecoderRules.formatOverrides(
                setup = setup,
                vendorParameters = current.vendorParameters,
                glRenderer = if (setup == DecoderSetup.VENDOR_LOW_LATENCY) glRendererProvider() else null,
            )
            val tuned = applyOverrides(format, overrides)
            current.wrapper.configure(tuned, surface, crypto, flags)
        }
        runSetup(start = false)
    }

    override fun start() {
        try {
            runSetup(start = true)
            if (setup != DecoderSetup.STANDARD) {
                logInfo("$name started with MediaCodec low-latency (${setup.name})")
            }
        } finally {
            configureCodec = null
        }
    }

    private fun runSetup(start: Boolean) {
        var needsConfigure = !start
        var previousFailure: RuntimeException? = null
        while (true) {
            try {
                if (needsConfigure) checkNotNull(configureCodec).invoke()
                if (start) codec.start()
                return
            } catch (failure: RuntimeException) {
                previousFailure?.takeUnless { it === failure }?.let(failure::addSuppressed)
                val fallback = setup.fallback()
                if (fallback == null || configureCodec == null) {
                    closeAfterFailure(failure)
                    throw failure
                }
                logInfo("$name rejected ${setup.name}, retrying ${fallback.name}")
                preferredSetup.compareAndSet(setup, fallback)
                setup = fallback
                try {
                    closeInstance()
                    instance = createCodec(setup)
                } catch (reopenFailure: Exception) {
                    val unavailable = if (reopenFailure is IOException) {
                        IllegalStateException("Could not reopen MediaCodec $name", reopenFailure)
                    } else reopenFailure
                    closeAfterFailure(unavailable)
                    if (unavailable !== failure) unavailable.addSuppressed(failure)
                    throw unavailable
                }
                previousFailure = failure
                needsConfigure = true
            }
        }
    }

    private fun closeAfterFailure(failure: Exception) {
        try { release() } catch (closeFailure: RuntimeException) {
            if (closeFailure !== failure) failure.addSuppressed(closeFailure)
        }
    }

    override fun release() {
        configureCodec = null
        closeInstance()
    }

    private fun closeInstance() {
        val old = instance
        instance = null
        old?.wrapper?.release()
    }

    override fun flush() = codec.flush()
    override fun stop() = codec.stop()
    override fun dequeueInputBuffer(timeoutUs: Long) = codec.dequeueInputBuffer(timeoutUs)
    override fun queueInputBuffer(index: Int, offset: Int, size: Int, pts: Long, flags: Int) =
        codec.queueInputBuffer(index, offset, size, pts, flags)
    override fun dequeueOutputBuffer(info: MediaCodec.BufferInfo, timeoutUs: Long) = codec.dequeueOutputBuffer(info, timeoutUs)
    override fun releaseOutputBuffer(index: Int, render: Boolean) = codec.releaseOutputBuffer(index, render)
    override fun getInputFormat(): MediaFormat = codec.inputFormat
    override fun getOutputFormat(): MediaFormat = codec.outputFormat
    override fun getOutputFormat(index: Int): MediaFormat = codec.getOutputFormat(index)
    override fun getInputBuffer(index: Int): ByteBuffer? = codec.getInputBuffer(index)
    override fun getOutputBuffer(index: Int): ByteBuffer? = codec.getOutputBuffer(index)
    override fun createInputSurface(): Surface = codec.createInputSurface()
    override fun setParameters(parameters: Bundle) = codec.setParameters(parameters)
    override fun getCodecInfo(): MediaCodecInfo = codec.codecInfo
}
