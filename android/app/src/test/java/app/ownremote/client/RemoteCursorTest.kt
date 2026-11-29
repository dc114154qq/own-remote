package app.ownremote.client

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteCursorTest {
    @Test
    fun initialDisplayAndCursorStateCanQueueBehindClipboardAndControlMessages() {
        val queue = InputMessageBacklog()
        val accepted = InputMessageBacklog.Admission.ACCEPTED
        repeat(4) { assertEquals(accepted, queue.admit("clipboard")) }
        assertEquals(InputMessageBacklog.Admission.DROP, queue.admit("clipboard"))
        repeat(8) { assertEquals(accepted, queue.admit("host-video-stats")) }
        assertEquals(accepted, queue.admit("displays"))
        assertEquals(accepted, queue.admit("cursor-state"))
        assertEquals(accepted, queue.admit("cursor-bitmap"))
        queue.finish("clipboard")
        assertEquals(accepted, queue.admit("clipboard"))

        repeat(53) { assertEquals(accepted, queue.admit("host-video-stats")) }
        assertEquals(InputMessageBacklog.Admission.CONTROL_OVERFLOW, queue.admit("displays"))
        assertEquals(InputMessageBacklog.Admission.DROP, queue.admit("cursor-state"))
    }

    @Test
    fun stateRequiresAValidDisplayEpochAndBoolean() {
        val state = JSONObject().put("type", "cursor-state").put("v", 1)
            .put("display", "display-1").put("epoch", 4).put("enabled", false)
        assertEquals(CursorState("display-1", 4, false), CursorState.parse(state))
        assertNull(CursorState.parse(state.put("enabled", "false")))
        assertNull(CursorState.parse(state.put("enabled", true).put("epoch", 0)))
        assertNull(CursorState.parse(state.put("epoch", 4).put("display", "")))
    }

    @Test
    fun hiddenPositionsNeedNoCoordinatesAndVisiblePositionsAreBounded() {
        val packet = JSONObject().put("type", "cursor-position").put("v", 1)
            .put("epoch", 4).put("seq", 5).put("visible", false)
        assertEquals(CursorDatagram(4, 5, null), CursorDatagram.parse(packet))
        packet.put("visible", true).put("shape", "hand").put("x", 0.5).put("y", 1.0)
        assertEquals(CursorDatagram(4, 5, RemoteCursorPosition(0.5f, 1f, CursorShape.HAND)),
            CursorDatagram.parse(packet))
        assertNull(CursorDatagram.parse(packet.put("x", -0.01)))
        assertNull(CursorDatagram.parse(packet.put("x", 0.5).put("seq", 0)))
        assertEquals(0xffff_ffffL, CursorDatagram.parse(packet.put("seq", 0xffff_ffffL))?.sequence)
        assertNull(CursorDatagram.parse(packet.put("seq", 0x1_0000_0000L)))
    }

    @Test
    fun earlyPositionIsHeldUntilTheCorrectDisplayAndEpochAreAuthorized() {
        val state = CursorReceiveState()
        val first = CursorDatagram(2, 1, RemoteCursorPosition(0.20f, 0.5f, CursorShape.ARROW))
        val latest = first.copy(sequence = 3, position = first.position?.copy(x = 0.3f))
        assertFalse(state.accept(latest, 100))
        assertFalse(state.accept(first, 105))
        assertFalse(state.enableOrDisable(CursorState("other", 2, true), "display-1"))
        assertNull(state.takeEarly(110))
        assertTrue(state.enableOrDisable(CursorState("display-1", 2, true), "display-1"))
        assertEquals(latest, state.takeEarly(115))
        assertFalse(state.accept(first, 120))
        assertTrue(state.accept(latest.copy(sequence = 4), 125))
    }

    @Test
    fun expiredAndRetiredEpochSamplesCannotMakeTheCursorReappear() {
        val state = CursorReceiveState()
        val sample = CursorDatagram(1, 2, RemoteCursorPosition(0.1f, 0.5f, CursorShape.HAND))
        assertFalse(state.accept(sample, 100))
        assertTrue(state.enableOrDisable(CursorState("screen", 1, true), "screen"))
        assertNull(state.takeEarly(100 + CursorReceiveState.freshnessMillis))
        state.reset()
        assertFalse(state.accept(sample, 3000))
        assertFalse(state.enableOrDisable(CursorState("screen", 1, true), "screen"))
        assertTrue(state.enableOrDisable(CursorState("screen", 2, true), "screen"))
        assertTrue(state.accept(sample.copy(epoch = 2), 3010))
    }

    @Test
    fun cursorPredictorRequiresVisibleHostSampleAndSettlesOnConvergenceOrExpiry() {
        val predictor = CursorPredictor()
        assertFalse(predictor.predictAbsolute(0.5f, 0.5f, 100L))
        assertNull(predictor.displayPosition(true, 100L))

        val host = RemoteCursorPosition(0.2f, 0.3f, CursorShape.IBEAM)
        predictor.onHostPosition(host, 100L)
        assertTrue(predictor.predictAbsolute(0.75f, 0.6f, 110L))
        assertEquals(RemoteCursorPosition(0.75f, 0.6f, CursorShape.IBEAM), predictor.displayPosition(true, 150L))
        assertEquals(host, predictor.displayPosition(false, 150L))

        // Host sample that has not converged yet keeps predicted coordinates until TTL.
        val mid = RemoteCursorPosition(0.45f, 0.5f, CursorShape.HAND)
        predictor.onHostPosition(mid, 160L)
        assertEquals(RemoteCursorPosition(0.75f, 0.6f, CursorShape.HAND), predictor.displayPosition(true, 170L))

        val settleStart = 110L + CursorPredictor.ttlMillis
        assertEquals(0.75f, predictor.displayPosition(true, settleStart)!!.x, 0.001f)
        assertEquals(0.60f, predictor.displayPosition(true, settleStart + CursorPredictor.settleMillis / 2)!!.x, 0.001f)
        assertEquals(mid, predictor.displayPosition(true, settleStart + CursorPredictor.settleMillis))
        assertNull(predictor.remainingMillis(settleStart + CursorPredictor.settleMillis))

        assertTrue(predictor.predictAbsolute(0.55f, 0.40f, 400L))
        predictor.onHostPosition(RemoteCursorPosition(0.551f, 0.4005f, CursorShape.HAND), 420L)
        assertNull(predictor.remainingMillis(420L))

        // Hidden host cursor clears prediction immediately.
        assertTrue(predictor.predictAbsolute(0.9f, 0.9f, 500L))
        predictor.onHostPosition(null, 510L)
        assertNull(predictor.displayPosition(true, 515L))
    }

    @Test
    fun localTouchpadKeepsItsTargetAndUsesTheLatestHostShape() {
        val predictor = CursorPredictor()
        val initial = RemoteCursorPosition(0.20f, 0.30f, CursorShape.ARROW)
        predictor.onHostPosition(initial, 100L)
        predictor.setTouchpadPosition(0.4f, 0.4f)
        val delayed = initial.copy(x = 0.28f, shape = CursorShape.HAND)
        predictor.onHostPosition(delayed, 132L)
        assertEquals(delayed.copy(x = 0.4f, y = 0.4f), predictor.displayPosition(true, 132L))
        assertEquals(delayed.copy(x = 0.4f, y = 0.4f), predictor.displayPosition(true, 1000L))
        assertEquals(delayed, predictor.displayPosition(false, 1000L))
        assertNull(predictor.remainingMillis(1000L))
        predictor.clearPrediction()
        assertEquals(delayed, predictor.displayPosition(true, 1000L))
    }

    @Test
    fun hiddenCursorDiscardsTouchpadPositionAndNextVisibleSampleReseedsIt() {
        val predictor = CursorPredictor()
        val initial = RemoteCursorPosition(0.20f, 0.30f, CursorShape.ARROW)
        predictor.onHostPosition(initial, 100L)
        predictor.setTouchpadPosition(0.8f, 0.6f)
        predictor.onHostPosition(null, 110L)
        assertFalse(predictor.setTouchpadPosition(0.9f, 0.9f))
        assertNull(predictor.displayPosition(true, 120L))
        predictor.onHostPosition(initial, 130L)
        assertEquals(initial, predictor.displayPosition(true, 130L))
        assertTrue(predictor.setTouchpadPosition(0.5f, 0.5f))
        assertEquals(initial.copy(x = 0.5f, y = 0.5f), predictor.displayPosition(true, 130L))
    }

    @Test
    fun customCursorBitmapPacketAndBitmapIdAreValidatedAndEpochScoped() {
        val samplePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
        val valid = JSONObject()
            .put("type", "cursor-bitmap")
            .put("v", 1)
            .put("epoch", 2)
            .put("id", "0123456789abcdef")
            .put("width", 32)
            .put("height", 32)
            .put("hotspotX", 16)
            .put("hotspotY", 12)
            .put("png", samplePng)
        val parsed = CursorBitmapPacket.parse(valid)
        assertEquals(CursorBitmapPacket(2, "0123456789abcdef", 32, 32, 16, 12, samplePng), parsed)
        assertNull(CursorBitmapPacket.parse(JSONObject(valid.toString()).put("hotspotX", 32)))
        assertNull(CursorBitmapPacket.parse(JSONObject(valid.toString()).put("width", 65)))
        assertNull(CursorBitmapPacket.parse(JSONObject(valid.toString()).put("id", "INVALID")))
        assertNull(CursorBitmapPacket.parse(JSONObject(valid.toString()).put("png", "not-a-png-base64-payload-12345")))

        val state = CursorReceiveState()
        assertFalse(state.acceptBitmap(parsed!!))
        assertTrue(state.enableOrDisable(CursorState("display-1", 2, true), "display-1"))
        assertTrue(state.acceptBitmap(parsed))
        assertFalse(state.acceptBitmap(parsed.copy(epoch = 1)))

        val posPacket = JSONObject()
            .put("type", "cursor-position").put("v", 1).put("epoch", 2).put("seq", 1)
            .put("visible", true).put("shape", "arrow").put("x", 0.5).put("y", 0.5)
            .put("bitmapId", "0123456789abcdef")
        assertEquals("0123456789abcdef", CursorDatagram.parse(posPacket)?.position?.bitmapId)
        assertNull(CursorDatagram.parse(JSONObject(posPacket.toString()).put("bitmapId", "bad")))
    }

    @Test
    fun cursorRenderMetricsMatchUuPointerMouseViewScalingAcrossHostDpi() {
        // UU_FIXED mode preserves exact UU Remote 4.49.0 20 dp scaling across DPI.
        val hiDpi = computeCursorRenderMetrics(
            bitmapWidth = 48, bitmapHeight = 48, hotspotX = 1, hotspotY = 0,
            hostDisplayScale = 1.5f, phoneDensity = 3.0f, sizeMode = CursorSizeMode.UU_FIXED,
        )
        assertEquals(60f, hiDpi.widthPx, 0.01f)
        assertEquals(60f, hiDpi.heightPx, 0.01f)
        assertEquals(1.25f, hiDpi.hotspotXPx, 0.01f)
        assertEquals(0f, hiDpi.hotspotYPx, 0.01f)

        val standard = computeCursorRenderMetrics(
            bitmapWidth = 32, bitmapHeight = 32, hotspotX = 16, hotspotY = 16,
            hostDisplayScale = 1.0f, phoneDensity = 3.0f, sizeMode = CursorSizeMode.UU_FIXED,
        )
        assertEquals(60f, standard.widthPx, 0.01f)
        assertEquals(30f, standard.hotspotXPx, 0.01f)
        assertEquals(30f, standard.hotspotYPx, 0.01f)

        val clamped = computeCursorRenderMetrics(
            bitmapWidth = 64, bitmapHeight = 64, hotspotX = 32, hotspotY = 16,
            hostDisplayScale = 2.0f, phoneDensity = 2.5f, maxDimensionPx = 30f, sizeMode = CursorSizeMode.UU_FIXED,
        )
        assertEquals(30f, clamped.widthPx, 0.01f)
        assertEquals(30f, clamped.heightPx, 0.01f)
        assertEquals(15f, clamped.hotspotXPx, 0.01f)
        assertEquals(7.5f, clamped.hotspotYPx, 0.01f)
    }

    @Test
    fun cursorRenderMetricsSupportDesktopProportionAndSizeModes() {
        // Xiaomi phone landscape (viewportHeight 1220 px, density 3.0) viewing 2560x1440 150% DPI monitor (48x48 cursor).
        // True 1:1 desktop proportion = 48 * (1220 / 1440) = 40.67 px (vs 60 px in UU_FIXED).
        val desktop2k = computeCursorRenderMetrics(
            bitmapWidth = 48, bitmapHeight = 48, hotspotX = 1, hotspotY = 0,
            hostDisplayScale = 1.5f, phoneDensity = 3.0f,
            hostDisplayHeightPx = 1440, viewportHeightPx = 1220f, sizeMode = CursorSizeMode.DESKTOP,
        )
        assertEquals(40.67f, desktop2k.widthPx, 0.05f)
        assertEquals(40.67f, desktop2k.heightPx, 0.05f)
        assertEquals(40.67f / 48f, desktop2k.hotspotXPx, 0.02f)

        // 2560x1600 laptop screen: 48 * (1220 / 1600) = 36.6 px.
        val desktop1600 = computeCursorRenderMetrics(
            bitmapWidth = 48, bitmapHeight = 48, hotspotX = 0, hotspotY = 0,
            hostDisplayScale = 1.5f, phoneDensity = 3.0f,
            hostDisplayHeightPx = 1600, viewportHeightPx = 1220f, sizeMode = CursorSizeMode.DESKTOP,
        )
        assertEquals(36.6f, desktop1600.widthPx, 0.05f)

        // SMALL mode is 0.8x of desktop proportion = 32.53 px.
        val small2k = computeCursorRenderMetrics(
            bitmapWidth = 48, bitmapHeight = 48, hotspotX = 1, hotspotY = 0,
            hostDisplayScale = 1.5f, phoneDensity = 3.0f,
            hostDisplayHeightPx = 1440, viewportHeightPx = 1220f, sizeMode = CursorSizeMode.SMALL,
        )
        assertEquals(32.53f, small2k.widthPx, 0.05f)

        // Portrait mode (viewportHeight 686 px): readability floor keeps DESKTOP >= 11 dp (33 px on 3.0 density).
        val portraitFloor = computeCursorRenderMetrics(
            bitmapWidth = 48, bitmapHeight = 48, hotspotX = 24, hotspotY = 24,
            hostDisplayScale = 1.5f, phoneDensity = 3.0f,
            hostDisplayHeightPx = 1440, viewportHeightPx = 686f, sizeMode = CursorSizeMode.DESKTOP,
        )
        assertEquals(33f, portraitFloor.widthPx, 0.01f)
        assertEquals(16.5f, portraitFloor.hotspotXPx, 0.01f)

        // LARGE mode gives fixed 26 dp (78 px on 3.0 density).
        val large = computeCursorRenderMetrics(
            bitmapWidth = 48, bitmapHeight = 48, hotspotX = 0, hotspotY = 0,
            hostDisplayScale = 1.5f, phoneDensity = 3.0f,
            hostDisplayHeightPx = 1440, viewportHeightPx = 1220f, sizeMode = CursorSizeMode.LARGE,
        )
        assertEquals(78f, large.widthPx, 0.01f)

        // Preference roundtrip defaults safely to DESKTOP.
        assertEquals(CursorSizeMode.DESKTOP, CursorSizeMode.fromPref(null))
        assertEquals(CursorSizeMode.DESKTOP, CursorSizeMode.fromPref("unknown"))
        for (mode in CursorSizeMode.entries) {
            assertEquals(mode, CursorSizeMode.fromPref(mode.prefValue))
        }
    }

    @Test
    fun offScreenCursorAllowsLocalTouchpadPointerWithRealBitmapWhileExplicitHideStillHides() {
        val offScreenPacket = JSONObject()
            .put("type", "cursor-position").put("v", 1).put("epoch", 2).put("seq", 3)
            .put("visible", false).put("offScreen", true)
            .put("shape", "hand").put("bitmapId", "0123456789abcdef")
        val parsed = CursorDatagram.parse(offScreenPacket)
        assertEquals(
            CursorDatagram(2, 3, null, offScreen = true, hintShape = CursorShape.HAND, hintBitmapId = "0123456789abcdef"),
            parsed,
        )

        val predictor = CursorPredictor()
        predictor.setEnabled(true)
        assertTrue(predictor.setTouchpadPosition(0.5f, 0.5f))
        assertEquals(RemoteCursorPosition(0.5f, 0.5f, CursorShape.ARROW, null), predictor.displayPosition(true, 100L))
        predictor.onHostOffScreen(CursorShape.HAND, "0123456789abcdef")
        assertEquals(
            RemoteCursorPosition(0.5f, 0.5f, CursorShape.HAND, "0123456789abcdef"),
            predictor.displayPosition(true, 120L),
        )
        assertNull(predictor.displayPosition(false, 120L))

        // Explicit OS/game hidden cursor still hides the touchpad pointer.
        predictor.onHostPosition(null, 140L)
        assertFalse(predictor.setTouchpadPosition(0.6f, 0.6f))
        assertNull(predictor.displayPosition(true, 150L))
    }
}
