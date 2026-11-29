package org.webrtc

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCrypto
import android.media.MediaFormat
import android.os.Bundle
import android.view.Surface
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicReference

class RemoteVideoDecoderFactoryTest {
    @Test
    fun operatingRateSkipsUnavailableAndBlacklistedAdrenoRenderers() {
        assertFalse(LowLatencyDecoderRules.isOperatingRateAllowed(null))
        assertFalse(LowLatencyDecoderRules.isOperatingRateAllowed("   "))
        assertFalse(LowLatencyDecoderRules.isOperatingRateAllowed("Adreno (TM) 620"))
        assertFalse(LowLatencyDecoderRules.isOperatingRateAllowed("Adreno (TM) 730"))
        assertFalse(LowLatencyDecoderRules.isOperatingRateAllowed("ANGLE (Qualcomm, Adreno 620)"))
        assertTrue(LowLatencyDecoderRules.isOperatingRateAllowed("Adreno (TM) 750"))
        assertTrue(LowLatencyDecoderRules.isOperatingRateAllowed("Adreno (TM) 830"))
        assertTrue(LowLatencyDecoderRules.isOperatingRateAllowed("Mali-G715-Immortalis MC11"))
    }

    @Test
    fun formatOverridesMatchVerifiedUuVendorAndStandardKeys() {
        val supported = listOf(
            "vendor.qti-ext-dec-low-latency.enable",
            "vendor.qti-ext-dec-picture-order.enable",
            "vendor.qti-ext-dec-instant-decode.enable",
            "vendor.qti-ext-dec-info-misr.disable",
            "vendor.qti-ext-dec-error-correction.conceal",
            "vendor.amlogic.lowlatency.mode",
            "vendor.amlogic.tunnel.mode",
            "vendor.amlogic.frame-skip.enable",
            "vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req",
            "vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-rdy",
            "vendor.hisi-ext-video-dec-avc.video-scene-for-cloud-pc-req", // missing rdy partner
            "vendor.unknown.ignored",
        )
        val vendor = LowLatencyDecoderRules.formatOverrides(
            DecoderSetup.VENDOR_LOW_LATENCY,
            supported,
            "Adreno (TM) 830",
        )
        assertEquals(1, vendor["low-latency"])
        assertEquals(0, vendor["priority"])
        assertEquals(1, vendor["vdec-lowlatency"])
        assertEquals(32767, vendor["operating-rate"])
        assertEquals(1, vendor["vendor.qti-ext-dec-low-latency.enable"])
        assertEquals(1, vendor["vendor.qti-ext-dec-picture-order.enable"])
        assertEquals(1, vendor["vendor.qti-ext-dec-instant-decode.enable"])
        assertEquals(1, vendor["vendor.qti-ext-dec-info-misr.disable"])
        assertEquals(1, vendor["vendor.qti-ext-dec-error-correction.conceal"])
        assertEquals(1, vendor["vendor.amlogic.lowlatency.mode"])
        assertEquals(0, vendor["vendor.amlogic.tunnel.mode"])
        assertEquals(0, vendor["vendor.amlogic.frame-skip.enable"])
        assertEquals(1, vendor["vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req"])
        assertEquals(-1, vendor["vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-rdy"])
        assertFalse(vendor.containsKey("vendor.hisi-ext-video-dec-avc.video-scene-for-cloud-pc-req"))
        assertFalse(vendor.containsKey("vendor.unknown.ignored"))

        val blacklisted = LowLatencyDecoderRules.formatOverrides(
            DecoderSetup.VENDOR_LOW_LATENCY,
            supported,
            "Adreno (TM) 730",
        )
        assertFalse(blacklisted.containsKey("operating-rate"))
        assertEquals(0, blacklisted["priority"])

        val androidOnly = LowLatencyDecoderRules.formatOverrides(
            DecoderSetup.ANDROID_LOW_LATENCY,
            supported,
            "Adreno (TM) 830",
        )
        assertEquals(mapOf("low-latency" to 1, "priority" to 0), androidOnly)
        assertEquals(emptyMap<String, Int>(), LowLatencyDecoderRules.formatOverrides(DecoderSetup.STANDARD, supported, "Adreno (TM) 830"))
    }

    @Test
    fun lowLatencyMediaCodecFallsBackThroughVendorAndroidAndStandardAndReleasesOnFailure() {
        val preferred = AtomicReference(DecoderSetup.VENDOR_LOW_LATENCY)
        val created = mutableListOf<FakeCodec>()
        val appliedOverrides = mutableListOf<Map<String, Int>>()
        val logs = mutableListOf<String>()
        val codec = LowLatencyMediaCodec(
            name = "c2.qti.avc.decoder",
            preferredSetup = preferred,
            glRendererProvider = { "Adreno (TM) 830" },
            createCodec = { setup ->
                val fake = FakeCodec(
                    failConfigure = setup == DecoderSetup.VENDOR_LOW_LATENCY,
                    failStart = setup == DecoderSetup.ANDROID_LOW_LATENCY,
                )
                created += fake
                DecoderInstance(fake, listOf("vendor.qti-ext-dec-picture-order.enable"))
            },
            applyOverrides = { base, overrides ->
                appliedOverrides += overrides
                base
            },
            logInfo = { logs += it },
        )
        val dummyFormat = MediaFormat()
        codec.configure(dummyFormat, null, null, 0)
        assertEquals(DecoderSetup.ANDROID_LOW_LATENCY, preferred.get())
        assertTrue(created[0].released)
        assertFalse(created[1].released)

        codec.start()
        assertEquals(DecoderSetup.STANDARD, preferred.get())
        assertTrue(created[1].released)
        assertFalse(created[2].released)
        assertEquals(3, appliedOverrides.size)
        assertEquals(1, appliedOverrides[0]["vendor.qti-ext-dec-picture-order.enable"])
        assertEquals(32767, appliedOverrides[0]["operating-rate"])
        assertEquals(mapOf("low-latency" to 1, "priority" to 0), appliedOverrides[1])
        assertEquals(emptyMap<String, Int>(), appliedOverrides[2])

        // Reopen failure releases cleanly and propagates IllegalStateException.
        val failPreferred = AtomicReference(DecoderSetup.VENDOR_LOW_LATENCY)
        val firstFake = FakeCodec(failConfigure = true)
        val failingCodec = LowLatencyMediaCodec(
            name = "c2.qti.avc.decoder",
            preferredSetup = failPreferred,
            createCodec = { setup ->
                if (setup == DecoderSetup.VENDOR_LOW_LATENCY) DecoderInstance(firstFake, emptyList())
                else throw IOException("codec busy")
            },
            applyOverrides = { base, _ -> base },
            logInfo = {},
        )
        assertThrows(IllegalStateException::class.java) {
            failingCodec.configure(dummyFormat, null, null, 0)
        }
        assertTrue(firstFake.released)
    }

    private class FakeCodec(
        private val failConfigure: Boolean = false,
        private val failStart: Boolean = false,
    ) : MediaCodecWrapper {
        var released = false
        override fun configure(format: MediaFormat, surface: Surface?, crypto: MediaCrypto?, flags: Int) {
            if (failConfigure) throw IllegalArgumentException("rejected configure")
        }
        override fun start() {
            if (failStart) throw IllegalStateException("rejected start")
        }
        override fun flush() {}
        override fun stop() {}
        override fun release() { released = true }
        override fun dequeueInputBuffer(timeoutUs: Long) = -1
        override fun queueInputBuffer(index: Int, offset: Int, size: Int, pts: Long, flags: Int) {}
        override fun dequeueOutputBuffer(info: MediaCodec.BufferInfo, timeoutUs: Long) = -1
        override fun releaseOutputBuffer(index: Int, render: Boolean) {}
        override fun getInputFormat(): MediaFormat = throw UnsupportedOperationException()
        override fun getOutputFormat(): MediaFormat = throw UnsupportedOperationException()
        override fun getOutputFormat(index: Int): MediaFormat = throw UnsupportedOperationException()
        override fun getInputBuffer(index: Int): ByteBuffer? = null
        override fun getOutputBuffer(index: Int): ByteBuffer? = null
        override fun createInputSurface(): Surface = throw UnsupportedOperationException()
        override fun setParameters(parameters: Bundle) {}
        override fun getCodecInfo(): MediaCodecInfo = throw UnsupportedOperationException()
    }
}
