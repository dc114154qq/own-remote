package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoQualityTest {
    @Test
    fun preconfigureOnlyBoundedEvenMain10Sizes() {
        assertTrue(validHdrFrameSize(2560, 1440))
        assertTrue(validHdrFrameSize(2160, 3840))
        assertFalse(validHdrFrameSize(0, 0))
        assertFalse(validHdrFrameSize(2561, 1600))
        assertFalse(validHdrFrameSize(4096, 2160))
        assertFalse(validHdrFrameSize(3840, 3840))
    }

    @Test
    fun hdrSwitchRequiresANewRenderedKeyframeEvenWhenCaptureTimestampsRepeat() {
        val timeline = HdrFrameTimeline()
        val old = timeline.submit(100, true, 0)
        assertTrue(timeline.rendered(old, 0))
        assertFalse(timeline.rendered(old, 1))
        val delta = timeline.submit(100, false, 1)
        assertFalse(timeline.rendered(delta, 1))
        val next = timeline.submit(100, true, 1)
        assertFalse(timeline.rendered(old, 1))
        assertFalse(timeline.rendered(delta, 1))
        assertTrue(timeline.rendered(next, 1))
        assertFalse(timeline.rendered(next, 2))
        assertTrue(timeline.rendered(timeline.submit(0, true, 2), 2))
    }

    @Test
    fun preservesAllCombinationsOfSupportedCapsAndAuto() {
        VideoQuality.resolutions.forEach { (width, height) ->
            VideoQuality.frameRates.forEach { fps ->
                VideoQuality.bitrates.forEach { bitrate ->
                    val quality = VideoQuality(width, height, fps, bitrate)
                    assertEquals(width to height, quality.width to quality.height)
                    assertEquals(fps, quality.fps)
                    assertEquals(bitrate, quality.bitrateKbps)
                    assertEquals(quality, VideoQuality.decodePreference(quality.encodePreference()))
                }
            }
        }
    }

    @Test
    fun rejectsIncompleteOrUnsupportedSettings() {
        assertThrows(IllegalArgumentException::class.java) { VideoQuality(1280, 1080) }
        assertThrows(IllegalArgumentException::class.java) { VideoQuality(0, 720) }
        assertThrows(IllegalArgumentException::class.java) { VideoQuality(7680, 4320) }
        assertThrows(IllegalArgumentException::class.java) { VideoQuality(fps = 240) }
        assertThrows(IllegalArgumentException::class.java) { VideoQuality(bitrateKbps = 1_000) }
    }

    @Test
    fun labelsIndependentAutoValuesAndUsesMbps() {
        assertEquals("自动", VideoQuality().summary())
        assertEquals("自动分辨率 · 30 fps · 6 Mbps", VideoQuality(fps = 30, bitrateKbps = 6_000).summary())
        assertEquals("1440p · 自动帧率 · 自动码率", VideoQuality(2560, 1440).summary())
    }

    @Test
    fun startupOfferContainsOnlySavedEncodingLimits() {
        assertNull(VideoQuality().startupRequest())
        assertNull(VideoQuality(hdr = true).startupRequest())
        val preset = VideoQuality(1280, 720, 60, 4000, hdr = true).startupRequest()!!
        assertEquals(setOf("width", "height", "fps", "bitrateKbps"), preset.keys().asSequence().toSet())
        assertEquals(1280, preset.getInt("width"))
        assertEquals(720, preset.getInt("height"))
        assertEquals(60, preset.getInt("fps"))
        assertEquals(4000, preset.getInt("bitrateKbps"))
    }

    @Test
    fun startupReceiptMatchesAllOfferedEncodingLimits() {
        val quality = VideoQuality(1280, 720, 60, preset = VideoQualityPreset.HD)
        assertTrue(quality.matchesStartupLimits(quality.startupRequest()))
        assertFalse(quality.matchesStartupLimits(quality.copy(fps = 30).startupRequest()))
        assertFalse(quality.matchesStartupLimits(quality.copy(preset = null).startupRequest()))
        assertFalse(quality.matchesStartupLimits(quality.encodingLimits().put("fps", "60")))
        assertFalse(quality.matchesStartupLimits(quality.encodingLimits().put("hdr", true)))
        assertFalse(VideoQuality().matchesStartupLimits(VideoQuality().encodingLimits()))
    }

    @Test
    fun hdrOnlyStartupNeedsAnExplicitMatchingHdrReceipt() {
        val quality = VideoQuality(hdr = true)
        val hdr = quality.startupRequest(allowHdr = true)!!
        assertTrue(hdr.getBoolean("hdr"))
        assertTrue(quality.matchesStartupLimits(hdr, allowHdr = true))
        assertFalse(quality.matchesStartupLimits(hdr))
        assertFalse(quality.matchesStartupLimits(quality.encodingLimits(), allowHdr = true))
        assertFalse(quality.matchesStartupLimits(hdr.put("hdr", "true"), allowHdr = true))
    }

    @Test
    fun customBitrateUsesTheExtractedScaleAndStopsAtTheHostLimit() {
        val stops = mapOf(0 to 1, 19 to 20, 35 to 100, 45 to 200, 49 to 400, 50 to 500)
        stops.forEach { (progress, mbps) ->
            assertEquals(mbps * 1000, CustomBitrateScale.bitrate(progress, 500_000))
            assertEquals(progress, CustomBitrateScale.progress(mbps * 1000))
        }
        assertEquals(30_000, CustomBitrateScale.bitrate(21, 100_000))
        assertEquals(20, CustomBitrateScale.progress(22_000))
        assertEquals(22_000, CustomBitrateScale.bitrate(20, 22_000))
    }

    @Test
    fun customModeRemembersThePresetAndUsesOnlyTheNegotiatedBitrate() {
        val preset = VideoQuality(1920, 1080, 60, 8_000, hdr = true)
        val custom = preset.copy(customBitrateKbps = 35_000, useCustomBitrate = true)
        assertEquals(custom, VideoQuality.decodePreference(custom.encodePreference()))
        assertEquals(35_000, custom.startupRequest()!!.getInt("bitrateKbps"))
        val limited = custom.forHost(20_000)
        assertEquals(20_000, limited.encodingLimits().getInt("bitrateKbps"))
        assertEquals(preset.width, limited.encodingLimits().getInt("width"))
        assertEquals(preset.fps, limited.encodingLimits().getInt("fps"))

        val returned = custom.copy(useCustomBitrate = false)
        assertEquals(returned, custom.forHost(null))
        assertEquals(returned, VideoQuality.decodePreference(returned.encodePreference()))
        assertEquals(8_000, returned.encodingLimits().getInt("bitrateKbps"))
        assertEquals(35_000, returned.customBitrateKbps)
        assertNull(VideoQuality.decodePreference("1080/60/8000/0/1/750/1"))
    }

    @Test
    fun namedPresetAndEncodingGeometryAreIndependentAcrossModesAndReconnect() {
        val selected = VideoQuality(1920, 1080, 90, preset = VideoQualityPreset.HD)
        assertEquals(selected, VideoQuality.decodePreference(selected.encodePreference()))
        val startup = selected.startupRequest()!!
        assertEquals("hd", startup.getString("preset"))
        assertEquals(1920, startup.getInt("width"))
        assertEquals(90, startup.getInt("fps"))
        assertEquals(0, startup.getInt("bitrateKbps"))

        val custom = selected.copy(customBitrateKbps = 30_000, useCustomBitrate = true)
        val decoded = VideoQuality.decodePreference(custom.encodePreference())!!
        assertEquals(custom, decoded)
        assertEquals(false, decoded.encodingLimits().has("preset"))
        assertEquals("hd", decoded.copy(useCustomBitrate = false).encodingLimits().getString("preset"))
        assertNull(VideoQuality.decodePreference("1080/90/8000/0/0/0/0/hd"))
        assertNull(VideoQuality.decodePreference("1080/90/0/0/0/0/0/unknown"))
    }
    @Test
    fun autoAndHighRefreshUseDecoderLimitsAtRequestedRate() {
        for (fps in listOf(0, 60, 90, 120, 144)) {
            val auto = VideoQuality(fps = fps)
            val selected = nativeVideoHeight(auto, false) { _, height, rate ->
                assertEquals(if (fps == 0) 60 else fps, rate)
                height <= 1440
            }
            assertEquals(1440, selected)
        }
        assertEquals(1080, nativeVideoHeight(VideoQuality(2560, 1440, 144), true) { _, h, _ -> h <= 1080 })
        assertNull(nativeVideoHeight(VideoQuality(), false) { _, _, _ -> false })
    }
}
