package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TouchInputEngineTest {
    @Test
    fun twoFingerPointerScrollUsesTheLargerMotionAndOnlyItsDominantAxis() {
        val engine = TouchInputEngine(tapSlopPx = 8f, edgeMarginPx = 0f)
        engine.onSecondPointerDown(400f, 350f, 410f, 380f, 1000L)
        assertEquals(listOf(PointerAction.Wheel(0f, -15f)),
            engine.onTwoFingerMove(402f, 358f, 413f, 395f, 1000, 800, 1000, 800, nowMs = 1016L))

        // Finger spacing changes substantially after scrolling starts, but the viewport stays put.
        assertEquals(listOf(PointerAction.Wheel(0f, -180f)),
            engine.onTwoFingerMove(408f, 383f, 403f, 440f, 1000, 800, 1000, 800, nowMs = 1032L))
        assertEquals(listOf(PointerAction.Wheel(0f, 180f)),
            engine.onTwoFingerMove(408f, 343f, 403f, 395f, 1000, 800, 1000, 800, nowMs = 1048L))
        assertTrue(engine.onTwoFingerMove(408f, 343f, 403f, 395f, 1000, 800, 1000, 800, nowMs = 1064L).isEmpty())
        assertEquals(1f, engine.zoom)
        assertEquals(0f, engine.panX)
        assertEquals(0f, engine.panY)
        assertTrue(engine.onTwoFingerUp(1050L).isEmpty())

        engine.onSecondPointerDown(300f, 400f, 600f, 400f, 1000L)
        assertTrue(engine.onTwoFingerMove(240f, 400f, 660f, 400f, 1000, 800, 1000, 800, nowMs = 1016L).isEmpty())
        assertEquals(1.4f, engine.zoom)
        assertTrue(engine.onTwoFingerUp(1050L).isEmpty())
        val beforePan = engine.panX
        engine.onSecondPointerDown(240f, 400f, 660f, 400f, 1000L)
        assertEquals(listOf(PointerAction.Wheel(-60f, 0f)),
            engine.onTwoFingerMove(270f, 400f, 690f, 400f, 1000, 800, 1000, 800, nowMs = 1016L))
        assertEquals(beforePan, engine.panX, .001f)
    }

    @Test
    fun firstPointerMotionUsesWholeDeltaWhileTapAndHoldUseSeparateSlop() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.touchpadDisplaySize = 1000 to 800
        engine.onDown(100f, 100f, 0L, 1000, 800, 1000, 800)
        assertEquals(listOf(PointerAction.RelMove(2, 1)), engine.onMove(102f, 101f, 1000, 800, 1000, 800))
        assertEquals(listOf(PointerAction.RelMove(6, 7)), engine.onMove(108f, 108f, 1000, 800, 1000, 800))
        assertEquals(listOf(PointerAction.RelMove(4, -8)), engine.onMove(112f, 100f, 1000, 800, 1000, 800))
        assertEquals(listOf(PointerAction.RelMove(6, 0)), engine.onMove(118f, 100f, 1000, 800, 1000, 800))
        assertTrue(engine.onUp(80L).isEmpty())

        engine.onDown(100f, 100f, 500L, 1000, 800, 1000, 800)
        assertEquals(listOf(PointerAction.RelMove(6, 0)), engine.onMove(106f, 100f, 1000, 800, 1000, 800))
        assertEquals(listOf(PointerAction.RelMove(-6, 0)), engine.onMove(100f, 100f, 1000, 800, 1000, 800))
        assertTrue(engine.onLongPress(800L).isEmpty())
        assertTrue(engine.onUp(920L).isEmpty())

        engine.onDown(100f, 100f, 1000L, 1000, 800, 1000, 800)
        engine.onMove(110f, 110f, 1000, 800, 1000, 800)
        assertEquals(listOf(PointerAction.RelButton(0, true), PointerAction.RelButton(0, false)), engine.onUp(1299L))
    }

    @Test
    fun pointerTapRequiresAReleaseBefore300Milliseconds() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.onDown(100f, 100f, 0L, 1000, 800, 1000, 800)
        assertEquals(listOf(PointerAction.RelButton(0, true), PointerAction.RelButton(0, false)), engine.onUp(299L))
        engine.onDown(100f, 100f, 1000L, 1000, 800, 1000, 800)
        assertTrue(engine.onUp(1300L).isEmpty())
        engine.onDown(100f, 100f, 2000L, 1000, 800, 1000, 800)
        assertEquals(listOf(PointerAction.RelMove(5, 5)), engine.onMove(105f, 105f, 1000, 800, 1000, 800))
        assertTrue(engine.onLongPress(2299L).isEmpty())
        assertEquals(listOf(PointerAction.RelButton(0, true)), engine.onLongPress(2300L))
        assertEquals(listOf(PointerAction.RelMove(5, -5)), engine.onMove(110f, 100f, 1000, 800, 1000, 800))
        assertEquals(listOf(PointerAction.RelButton(0, false)), engine.onUp(2600L))
    }

    @Test
    fun offCenterPinchKeepsTheSameDesktopPointUnderTheFingers() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        val focusX = 700f
        val focusY = 580f
        fun point() = engine.screenToNormalized(focusX, focusY, 1000, 1000, 1000, 500, clampAlways = false)!!
        val initial = point()
        engine.onSecondPointerDown(650f, focusY, 750f, focusY, 1000L)
        assertTrue(engine.onTwoFingerMove(625f, focusY, 775f, focusY, 1000, 1000, 1000, 500, nowMs = 1016L).isEmpty())
        assertEquals(1.5f, engine.zoom, .001f)
        assertEquals(initial.first, point().first, .001f)
        assertEquals(initial.second, point().second, .001f)
        assertTrue(engine.onTwoFingerUp(1100L).isEmpty())

        engine.resetZoom()
        engine.onSecondPointerDown(600f, 500f, 800f, 500f, 1200L)
        engine.onTwoFingerMove(615f, 500f, 785f, 500f, 1000, 1000, 1000, 500, nowMs = 1216L)
        assertEquals(.85f, engine.zoom, .001f)
        engine.onTwoFingerMove(650f, 500f, 750f, 500f, 1000, 1000, 1000, 500, nowMs = 1232L)
        assertEquals(.8f, engine.zoom, .001f)
        engine.onTwoFingerMove(605f, 500f, 795f, 500f, 1000, 1000, 1000, 500, nowMs = 1248L)
        assertEquals(.95f, engine.zoom, .001f)
        assertTrue(engine.onTwoFingerUp(1300L).isEmpty())
        assertEquals(.95f, engine.zoom, .001f)
    }

    @Test
    fun parallelPanInViewingModeNeverTurnsIntoPinch() {
        for (mode in listOf(TouchMode.TOUCHPAD, TouchMode.DIRECT)) {
            val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
            engine.changeMode(mode)
            fun move(first: Float, second: Float, at: Long) =
                engine.onTwoFingerMove(first, 400f, second, 400f, 1000, 800, 1000, 800, nowMs = at, allowRemoteScroll = false)

            engine.onSecondPointerDown(400f, 400f, 600f, 400f, 1000L)
            assertTrue(move(350f, 650f, 1016L).isEmpty())
            assertEquals(1.5f, engine.zoom, .001f)
            assertTrue(engine.onTwoFingerUp(1100L).isEmpty())

            engine.onSecondPointerDown(350f, 400f, 650f, 400f, 1200L)
            assertTrue(move(350f, 663f, 1216L).isEmpty()) // The second finger starts ahead.
            assertEquals(0f, engine.panX, .001f)
            assertEquals(1.5f, engine.zoom, .001f)
            assertTrue(move(360f, 680f, 1232L).isEmpty()) // Parallel motion with a change in span.
            assertEquals(20f, engine.panX, .001f)
            assertTrue(move(340f, 700f, 1248L).isEmpty()) // Later motion stays a pan.
            assertEquals(20f, engine.panX, .001f)
            assertEquals(1.5f, engine.zoom, .001f)
            assertTrue(engine.onTwoFingerUp(1300L).isEmpty())
        }
    }

    @Test
    fun pinchBeyondEitherLimitReturnsToFitOnReleaseAndDoesNotClick() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.onSecondPointerDown(550f, 440f, 650f, 440f, 1000L)
        engine.onTwoFingerMove(250f, 440f, 950f, 440f, 1200, 800, 1200, 800, nowMs = 1060L)
        assertEquals(6f, engine.zoom, .001f)
        assertTrue(engine.panY < 0)
        assertTrue(engine.onTwoFingerUp(1120L).isEmpty())
        assertEquals(1f, engine.zoom)
        assertEquals(0f, engine.panX)
        assertEquals(0f, engine.panY)
        assertTrue(engine.onUp(1130L).isEmpty())

        engine.onSecondPointerDown(400f, 440f, 800f, 440f, 1200L)
        engine.onTwoFingerMove(440f, 440f, 760f, 440f, 1200, 800, 1200, 800, nowMs = 1260L)
        assertEquals(.8f, engine.zoom, .001f)
        val scrollAfterShrink = engine.onTwoFingerUp(1300L)
        assertTrue(scrollAfterShrink.isEmpty())
        assertEquals(.8f, engine.zoom)
        engine.onSecondPointerDown(400f, 440f, 800f, 440f, 1400L)
        assertEquals(listOf(PointerAction.Wheel(0f, -70f)),
            engine.onTwoFingerMove(400f, 475f, 800f, 467f, 1200, 800, 1200, 800, nowMs = 1440L))
        assertTrue(engine.onTwoFingerUp(1500L).isEmpty())

        engine.onSecondPointerDown(400f, 440f, 800f, 440f, 1600L)
        engine.onTwoFingerMove(425f, 440f, 775f, 440f, 1200, 800, 1200, 800, nowMs = 1660L)
        assertEquals(.8f, engine.zoom, .001f)
        assertTrue(engine.onTwoFingerUp(1700L).isEmpty())
        assertEquals(1f, engine.zoom)
    }

    @Test
    fun pinchIntentSurvivesParallelMotionAndCanStartWithOneAnchoredFinger() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.changeMode(TouchMode.DIRECT)
        engine.onSecondPointerDown(400f, 400f, 600f, 400f, 1000L)
        assertTrue(engine.onTwoFingerMove(400f, 400f, 625f, 400f, 1000, 800, 1000, 800, nowMs = 1016L).isEmpty())
        assertEquals(1f, engine.zoom, .001f)
        assertTrue(engine.onTwoFingerMove(400f, 400f, 625f, 400f, 1000, 800, 1000, 800, nowMs = 1515L).isEmpty())
        assertEquals(1f, engine.zoom, .001f)
        assertTrue(engine.onTwoFingerMove(400f, 400f, 625f, 400f, 1000, 800, 1000, 800, nowMs = 1516L).isEmpty())
        assertEquals(1.125f, engine.zoom, .001f)
        val pan = engine.panX
        assertTrue(engine.onTwoFingerMove(440f, 400f, 665f, 400f, 1000, 800, 1000, 800, nowMs = 1532L).isEmpty())
        assertEquals(1.125f, engine.zoom, .001f)
        assertEquals(pan, engine.panX, .001f)
        assertTrue(engine.onTwoFingerUp(1550L).isEmpty())
        assertTrue(engine.onUp(1560L).isEmpty())
    }

    @Test
    fun initialMotionBelowSystemSlopWaits50Milliseconds() {
        val engine = TouchInputEngine(tapSlopPx = 15f, pointerTapSlopPx = 8f, edgeMarginPx = 0f)
        fun move(at: Long) = engine.onTwoFingerMove(406f, 400f, 606f, 400f, 1000, 800, 1000, 800, nowMs = at)
        engine.onSecondPointerDown(400f, 400f, 600f, 400f, 1000L)
        assertTrue(move(1016L).isEmpty())
        assertTrue(move(1065L).isEmpty())
        assertEquals(listOf(PointerAction.Wheel(-6f, 0f)), move(1066L))
        assertTrue(engine.onTwoFingerUp(1100L).isEmpty())
    }

    @Test
    fun pointerDragWithLocalCursorReleasesOnCancelOrSecondFinger() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        fun hold(at: Long) {
            engine.onDown(100f, 100f, at, 1000, 800, 1000, 800)
            assertEquals(listOf(PointerAction.RelButton(0, true)), engine.onLongPress(at + 300))
        }

        hold(0)
        val move = engine.onMove(110f, 110f, 1000, 800, 1000, 800, localCursor = .5f to .5f)
        assertTrue(move.single() is PointerAction.TouchpadMove)
        assertEquals(listOf(PointerAction.RelButton(0, false)), engine.onCancel())
        assertTrue(engine.onUp(450L).isEmpty())

        hold(1000)
        assertEquals(listOf(PointerAction.RelButton(0, false)),
            engine.onSecondPointerDown(100f, 100f, 200f, 100f, 1400L))
        assertTrue(engine.onTwoFingerUp(1450L).isEmpty())
        assertTrue(engine.onUp(1460L).isEmpty())
    }

    @Test
    fun pointerTwoFingerTapSendsOneRightClickWithin300Milliseconds() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        fun chord(at: Long) {
            engine.onDown(100f, 100f, at, 1000, 800, 1000, 800)
            assertTrue(engine.onSecondPointerDown(100f, 100f, 200f, 100f, at + 25).isEmpty())
        }
        chord(0)
        assertEquals(listOf(PointerAction.RelButton(2, true), PointerAction.RelButton(2, false)), engine.onTwoFingerUp(324))
        assertTrue(engine.onUp(330).isEmpty())

        chord(1000)
        assertTrue(engine.onTwoFingerUp(1325).isEmpty())
        assertTrue(engine.onUp(1330).isEmpty())

        chord(2000)
        engine.onTwoFingerMove(103f, 112f, 197f, 88f, 1000, 800, 1000, 800, nowMs = 1416L)
        assertTrue(engine.onTwoFingerUp(2100).isEmpty())
        assertTrue(engine.onUp(2110).isEmpty())
    }

    @Test
    fun visibleTouchpadCursorUsesViewportCoordinatesAndCanReverseFromAnEdgeImmediately() {
        val engine = TouchInputEngine(tapSlopPx = 16f, edgeMarginPx = 0f)
        engine.touchpadDisplaySize = 3840 to 2160
        engine.onDown(100f, 100f, 0L, 1000, 800, 1000, 500)
        fun move(x: Float, y: Float, from: Pair<Float, Float>) =
            engine.onMove(x, y, 1000, 800, 1000, 500, from).single() as PointerAction.TouchpadMove

        val first = move(101f, 100.25f, 0.99f to 0.5f)
        assertEquals(0.991f, first.x, 0.0001f)
        assertEquals(0.5005f, first.y, 0.0001f)

        val atEdge = move(130f, 150f, first.x to first.y)
        assertEquals(1f, atEdge.x, 0.0001f)
        assertEquals(0.60f, atEdge.y, 0.0001f)

        val reversed = move(120f, 149.75f, atEdge.x to atEdge.y)
        assertEquals(0.99f, reversed.x, 0.0001f)
        assertEquals(0.5995f, reversed.y, 0.0001f)
    }

    @Test
    fun fullScreenPointerPansZoomedVideoByTheVisibleEdgeOverflow() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.onSecondPointerDown(300f, 400f, 700f, 400f, 1000L)
        engine.onTwoFingerMove(100f, 400f, 900f, 400f, 1000, 800, 1000, 800, nowMs = 1016L)
        engine.onTwoFingerUp(1050L)
        assertEquals(VideoViewport(-500f, -400f, 2000f, 1600f), engine.computeViewport(1000, 800, 1000, 800))

        engine.onDown(100f, 100f, 0L, 1000, 800, 1000, 800)
        val outward = engine.onMove(150f, 50f, 1000, 800, 1000, 800, 0.735f to 0.26875f)
            .single() as PointerAction.TouchpadMove
        assertEquals(0.746f, outward.x, 0.0001f)
        assertEquals(0.255f, outward.y, 0.0001f)
        assertEquals(outward.x, outward.localX, 0.0001f)
        assertEquals(outward.y, outward.localY, 0.0001f)
        assertEquals(-28f, engine.panX, 0.0001f)
        assertEquals(28f, engine.panY, 0.0001f)

        val reverse = engine.onMove(130f, 70f, 1000, 800, 1000, 800, outward.localX to outward.localY)
            .single() as PointerAction.TouchpadMove
        assertEquals(0.736f, reverse.x, 0.0001f)
        assertEquals(0.2675f, reverse.y, 0.0001f)
        assertEquals(-28f, engine.panX, 0.0001f)
        assertEquals(28f, engine.panY, 0.0001f)
    }

    @Test
    fun fullScreenPointerStopsPanningWhenTheDesktopEdgeBecomesVisible() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f, pointerPanMarginPx = 16f)
        engine.fitMode = DisplayFitMode.FILL
        engine.onSecondPointerDown(300f, 400f, 700f, 400f, 1000L)
        engine.onTwoFingerMove(250f, 400f, 650f, 400f, 1000, 800, 1100, 800, nowMs = 1016L, allowRemoteScroll = false)
        engine.onTwoFingerUp(1050L)
        assertEquals(VideoViewport(-100f, 0f, 1100f, 800f), engine.computeViewport(1000, 800, 1100, 800))

        engine.onDown(100f, 100f, 0L, 1000, 800, 1100, 800)
        val edge = engine.onMove(300f, 100f, 1000, 800, 1100, 800, 0.9f to 0.5f)
            .single() as PointerAction.TouchpadMove
        assertEquals(1f, edge.x, 0.0001f)
        assertEquals(1f, edge.localX, 0.0001f)
        assertEquals(-50f, engine.panX, 0.0001f)
        assertTrue(engine.onUp(100L).isEmpty())
    }

    @Test
    fun heldDragAdvancesOnEverySampleWhenItPansTheZoomedDesktop() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f, pointerPanMarginPx = 8f)
        engine.onSecondPointerDown(300f, 400f, 700f, 400f, 1000L)
        engine.onTwoFingerMove(100f, 400f, 900f, 400f, 1000, 800, 1000, 800, nowMs = 1016L)
        engine.onTwoFingerUp(1050L)
        engine.onDown(100f, 400f, 1100L, 1000, 800, 1000, 800)
        assertEquals(listOf(PointerAction.RelButton(0, true)), engine.onLongPress(1400L))
        var point = .746f to .5f // Cursor starts 8 px inside the right edge at 2×.
        for (x in listOf(120f, 140f, 160f)) {
            val move = engine.onMove(x, 400f, 1000, 800, 1000, 800, point).single() as PointerAction.TouchpadMove
            assertEquals(.01f, move.x - point.first, .0001f)
            assertEquals(move.x, move.localX, .0001f)
            val frame = requireNotNull(engine.computeViewport(1000, 800, 1000, 800))
            assertEquals(992f, frame.left + move.localX * frame.width, .001f)
            point = move.localX to move.localY
        }
        assertEquals(-60f, engine.panX, .001f)
        assertEquals(listOf(PointerAction.RelButton(0, false)), engine.onUp(1520L))
    }

    @Test
    fun virtualTouchpadKeepsTheHotspotAtTheVisibleEdgeWhileTheVideoPans() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.onSecondPointerDown(300f, 400f, 700f, 400f, 1000L)
        engine.onTwoFingerMove(100f, 400f, 900f, 400f, 1000, 800, 1000, 800, nowMs = 1016L)
        engine.onTwoFingerUp(1050L)
        val viewport = requireNotNull(engine.computeViewport(1000, 800, 1000, 800))
        val move = engine.moveLocalPointer(0.735f, 0.5f, 50f, 0f, viewport,
            1000, 800, carryCursorWithFrame = false)
        assertEquals(-28f, engine.panX, 0.0001f)
        assertEquals(0.76f, move.x, 0.0001f)
        assertEquals(move.x, move.localX, 0.0001f)
        assertEquals(992f, viewport.left + engine.panX + move.localX * viewport.width, 0.0001f)
    }

    @Test
    fun keyboardAutoShiftCentersOccludedAnchorAndKeepsCoordinatesAligned() {
        // 1920x1080 landscape viewer, 500px keyboard => keyboardTopY = 580.
        // Anchor at y = 250 (already visible above keyboard) => no shift.
        assertEquals(0f, computeKeyboardShiftY(1080, 500f, 1080f, 250f), 0.01f)
        // Anchor at y = 700 (covered) => centers at 580/2 = 290 => shift = -410.
        assertEquals(-410f, computeKeyboardShiftY(1080, 500f, 1080f, 700f), 0.01f)
        // Anchor at y = 980 (near bottom) => desired -690 clamped to keyboardTopY - frameBottom = -500.
        assertEquals(-500f, computeKeyboardShiftY(1080, 500f, 1080f, 980f), 0.01f)
        // Null anchor defaults to frameBottom => shifts bottom up flush with keyboard.
        assertEquals(-500f, computeKeyboardShiftY(1080, 500f, 1080f, null), 0.01f)
        // Keyboard closed => 0 shift.
        assertEquals(0f, computeKeyboardShiftY(1080, 0f, 1080f, 900f), 0.01f)

        // Verify viewport and screenToNormalized stay pixel-aligned while shifted upward.
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.setKeyboardShiftY(-410f)
        val shifted = requireNotNull(engine.computeViewport(1920, 1080, 1920, 1080))
        assertEquals(-410f, shifted.top, 0.01f)
        assertEquals(0f, requireNotNull(engine.computeBaseViewport(1920, 1080, 1920, 1080)).top, 0.01f)
        // Point originally at y = 700 (norm = 700/1080) now renders at screen y = 290.
        val norm = requireNotNull(engine.screenToNormalized(960f, 290f, 1920, 1080, 1920, 1080, clampAlways = false))
        assertEquals(0.5f, norm.first, 0.001f)
        assertEquals(700f / 1080f, norm.second, 0.001f)
        engine.reset()
        assertEquals(0f, engine.keyboardShiftY, 0.01f)
    }

    @Test
    fun pointerMotionSupportsHighRefreshWithoutAnUnboundedSendRate() {
        assertEquals(16L, pointerMoveInterval(60f))
        assertEquals(11L, pointerMoveInterval(90f))
        assertEquals(8L, pointerMoveInterval(120f))
        assertEquals(8L, pointerMoveInterval(240f))
        assertEquals(16L, pointerMoveInterval(Float.NaN))
    }

    @Test
    fun startupBitrateResolutionStepsKeepTheViewportUntilAspectOrDisplayChanges() {
        val viewport = StableVideoViewport()
        assertTrue(viewport.frame(320, 180, 0))
        assertFalse(viewport.frame(640, 360, 0))
        assertFalse(viewport.frame(848, 480, 0))
        assertFalse(viewport.frame(1920, 1080, 0))
        assertEquals(320 to 180, viewport.size)
        assertTrue(viewport.frame(1280, 800, 0))
        assertTrue(viewport.frame(1920, 1200, 1))
        viewport.reset()
        assertTrue(viewport.frame(1920, 1080, 0))
    }
    @Test
    fun computesExactZeroCropFitSizeForWidePhoneStreamingDesktop() {
        val engine = TouchInputEngine(tapSlopPx = 20f, edgeMarginPx = 40f)
        // Xiaomi 17 style 20:9 landscape (2656x1220) streaming 16:10 Windows laptop (2560x1600)
        engine.fitMode = DisplayFitMode.FIT
        val (fitW, fitH) = engine.computeFittedSize(2656, 1220, 2560, 1600)!!
        assertEquals(1952, fitW)
        assertEquals(1220, fitH)

        // Fill mode scales to fill full width
        engine.fitMode = DisplayFitMode.FILL
        val (fillW, fillH) = engine.computeFittedSize(2656, 1220, 2560, 1600)!!
        assertEquals(2656, fillW)
        assertEquals(1660, fillH)
    }

    @Test
    fun clampsTopRightCornerEdgeTapInsteadOfDroppingClick() {
        val engine = TouchInputEngine(tapSlopPx = 20f, edgeMarginPx = 40f)
        engine.changeMode(TouchMode.DIRECT)
        val vp = engine.computeViewport(1080, 2400, 2560, 1440)!!
        val down = engine.onDown(vp.left + vp.width + 10f, vp.top - 15f, 100L, 1080, 2400, 2560, 1440)
        assertEquals(1, down.size)
        val hover = down[0] as PointerAction.Move
        assertEquals(1f, hover.x, 0.001f)
        assertEquals(0f, hover.y, 0.001f)

        val wobble = engine.onMove(vp.left + vp.width + 2f, vp.top - 8f, 1080, 2400, 2560, 1440)
        assertTrue(wobble.isEmpty())

        val up = engine.onUp(160L)
        assertEquals(2, up.size)
        val press = up[0] as PointerAction.Button
        val release = up[1] as PointerAction.Button
        assertEquals(0, press.button)
        assertTrue(press.down)
        assertEquals(1f, press.x, 0.001f)
        assertEquals(0f, press.y, 0.001f)
        assertEquals(0, release.button)
        assertTrue(!release.down)

        assertNull(engine.screenToNormalized(500f, 100f, 1080, 2400, 2560, 1440, clampAlways = false))
    }

    @Test
    fun touchpadUsesSingleRealCursorViaRelativeMoveAndInPlaceButtons() {
        val engine = TouchInputEngine(tapSlopPx = 15f, edgeMarginPx = 20f)
        engine.touchpadDisplaySize = 2560 to 1600

        // Touch down anywhere (even black margin on 20:9 screen) does not teleport cursor
        assertTrue(engine.onDown(50f, 400f, 100L, 2656, 1220, 2560, 1600).isEmpty())
        val moved = engine.onMove(250f, 300f, 2656, 1220, 2560, 1600)
        assertEquals(1, moved.size)
        val rel = moved[0] as PointerAction.RelMove
        assertTrue(rel.dx > 200)
        assertTrue(rel.dy < -100)
        assertTrue(engine.onUp(200L).isEmpty())

        // Single tap triggers in-place left click (no absolute teleport)
        assertTrue(engine.onDown(500f, 500f, 500L, 2656, 1220, 2560, 1600).isEmpty())
        val click = engine.onUp(550L)
        assertEquals(2, click.size)
        assertEquals(PointerAction.RelButton(0, true), click[0])
        assertEquals(PointerAction.RelButton(0, false), click[1])

        // A new slide shortly after a click moves the cursor without pressing a button.
        val dd = engine.onDown(500f, 500f, 650L, 2656, 1220, 2560, 1600)
        assertTrue(dd.isEmpty())
        val dragMove = engine.onMove(560f, 520f, 2656, 1220, 2560, 1600)
        assertTrue(dragMove[0] is PointerAction.RelMove)
        assertTrue(engine.onUp(750L).isEmpty())

        // Two-finger tap triggers in-place right click
        engine.onDown(400f, 400f, 990L, 2656, 1220, 2560, 1600)
        engine.onSecondPointerDown(400f, 400f, 500f, 400f, 1000L)
        val rc = engine.onTwoFingerUp(1050L)
        assertEquals(listOf(PointerAction.RelButton(2, true), PointerAction.RelButton(2, false)), rc)

        // Two-finger pinch zooms cleanly
        engine.onSecondPointerDown(400f, 500f, 600f, 500f, 1000L)
        engine.onTwoFingerMove(300f, 500f, 700f, 500f, 2656, 1220, 2560, 1600, nowMs = 1016L)
        assertTrue(engine.zoom > 1.5f)
    }

    @Test
    fun touchpadDisplacementDoesNotDependOnEventBatchingOrEncodedResolution() {
        fun moveAlong(steps: Int, frameWidth: Int, frameHeight: Int): Pair<Int, Int> {
            val engine = TouchInputEngine(tapSlopPx = 4f, edgeMarginPx = 0f)
            engine.touchpadDisplaySize = 1920 to 1080
            engine.onDown(50f, 400f, 100L, 1920, 1080, frameWidth, frameHeight)
            val moves = (1..steps).flatMap { point ->
                val fraction = point.toFloat() / steps
                engine.onMove(50f + 40f * fraction, 400f - 40f * fraction, 1920, 1080, frameWidth, frameHeight)
                    .filterIsInstance<PointerAction.RelMove>()
            }
            return moves.sumOf { it.dx } to moves.sumOf { it.dy }
        }
        assertEquals(40 to -40, moveAlong(100, 1920, 1080))
        assertEquals(40 to -40, moveAlong(1, 1280, 720))
    }

    @Test
    fun directLongPressDoesNotStartAnUnreleasedLeftDrag() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.changeMode(TouchMode.DIRECT)
        engine.onDown(500f, 500f, 100L, 1000, 1000, 1000, 1000)
        assertEquals(listOf(PointerAction.Button(2, true, .5f, .5f), PointerAction.Button(2, false, .5f, .5f)),
            engine.onLongPress(640L))
        assertTrue(engine.onMove(750f, 750f, 1000, 1000, 1000, 1000).isEmpty())
        assertTrue(engine.onUp(700L).isEmpty())
        assertTrue(engine.onCancel().isEmpty())
    }

    @Test
    fun doubleTapClicksTwiceAndModeChangeReleasesAnExplicitHold() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        fun down(time: Long) = engine.onDown(500f, 500f, time, 1000, 1000, 1000, 1000)
        val click = listOf(PointerAction.RelButton(0, true), PointerAction.RelButton(0, false))
        assertTrue(down(100L).isEmpty())
        assertEquals(click, engine.onUp(150L))
        assertTrue(down(200L).isEmpty())
        assertEquals(click, engine.onUp(250L))
        assertTrue(down(300L).isEmpty())
        assertEquals(listOf(PointerAction.RelButton(0, true)), engine.onLongPress(600L))
        assertEquals(listOf(PointerAction.RelButton(0, false)), engine.changeMode(TouchMode.DIRECT))
        assertTrue(engine.onUp(630L).isEmpty())
        engine.changeMode(TouchMode.TOUCHPAD)
        assertTrue(down(650L).isEmpty())
        assertEquals(click, engine.onUp(700L))
        engine.reset()
        assertTrue(down(750L).isEmpty())
    }

    @Test
    fun movingImmediatelyAfterATapDoesNotStartDrag() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        fun down(time: Long) = engine.onDown(500f, 500f, time, 1000, 1000, 1000, 1000)
        assertTrue(down(100L).isEmpty())
        engine.onUp(150L)
        assertTrue(down(200L).isEmpty())
        assertEquals(listOf(PointerAction.RelMove(50, 0)), engine.onMove(550f, 500f, 1000, 1000, 1000, 1000))
        assertTrue(engine.onUp(250L).isEmpty())
        assertTrue(down(280L).isEmpty())
    }

    @Test
    fun aFreshDownOutsideTheDirectViewportReleasesAndEndsAnInterruptedDrag() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.changeMode(TouchMode.DIRECT)
        engine.onDown(500f, 500f, 100L, 1000, 1000, 1000, 500)
        assertTrue(engine.onMove(550f, 550f, 1000, 1000, 1000, 500).first() is PointerAction.Button)
        assertEquals(listOf(PointerAction.Button(0, false, .55f, .6f)),
            engine.onDown(500f, 50f, 200L, 1000, 1000, 1000, 500))
        assertTrue(engine.onMove(500f, 500f, 1000, 1000, 1000, 500).isEmpty())
        assertTrue(engine.onUp(300L).isEmpty())
    }

    @Test
    fun hardwareButtonStateDeduplicatesTouchAndGenericEventsAndKeepsOwnershipPerButton() {
        val buttons = MouseButtons()
        assertEquals(false, buttons.update(0, false, 7))
        assertTrue(buttons.update(0, true, 7))
        assertEquals(false, buttons.update(0, true, 7))
        assertEquals(false, buttons.update(0, false, 8))
        assertTrue(buttons.update(2, true, 8))
        assertTrue(buttons.update(0, false, 7))
        assertEquals(false, buttons.update(0, false, 7))
        assertTrue(buttons.isHeld())
        buttons.reset()
        assertEquals(false, buttons.isHeld())
        assertEquals(false, buttons.update(2, false, 8))
    }

    @Test
    fun continuousRightClickHoldsButtonTwoAcrossMovesAndReleasesOnUpOrToggle() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.touchpadDisplaySize = 1920 to 1080
        engine.capturedMouseSensitivity = 1.4f
        assertEquals(1.4f, engine.capturedMouseSensitivity, 0.001f)
        assertTrue(engine.setContinuousRightClick(true).isEmpty())

        // Touchpad mode: holds RelButton(2, true), moves relatively, releases on up.
        assertEquals(listOf(PointerAction.RelButton(2, true)), engine.onDown(200f, 200f, 100L, 1920, 1080, 1920, 1080))
        val move = engine.onMove(240f, 210f, 1920, 1080, 1920, 1080)
        assertEquals(listOf(PointerAction.RelMove(40, 10)), move)
        assertTrue(engine.onLongPress(900L).isEmpty())
        assertEquals(listOf(PointerAction.RelButton(2, false)), engine.onUp(950L))

        // Toggling off mid-gesture releases held right button cleanly.
        assertEquals(listOf(PointerAction.RelButton(2, true)), engine.onDown(300f, 300f, 1000L, 1920, 1080, 1920, 1080))
        assertEquals(listOf(PointerAction.RelButton(2, false)), engine.setContinuousRightClick(false))
        assertTrue(engine.onUp(1050L).isEmpty())

        // Direct mode: holds absolute Button(2, true), moves cursor, releases on up.
        engine.changeMode(TouchMode.DIRECT)
        engine.setContinuousRightClick(true)
        assertEquals(listOf(PointerAction.Button(2, true, 0.5f, 0.5f)), engine.onDown(500f, 500f, 2000L, 1000, 1000, 1000, 1000))
        assertEquals(listOf(PointerAction.Move(0.6f, 0.4f)), engine.onMove(600f, 400f, 1000, 1000, 1000, 1000))
        assertEquals(listOf(PointerAction.Button(2, false, 0.6f, 0.4f)), engine.onUp(2100L))
        engine.reset()
        assertEquals(false, engine.continuousRightClick)
    }

    @Test
    fun nativeTouchMapsMultipleContactsAndCancelsCleanlyOnModeChange() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f)
        engine.changeMode(TouchMode.NATIVE_TOUCH)

        val down1 = engine.onNativeTouch(0, 0, listOf(Triple(42, 200f, 300f)), 1000, 1000, 1000, 1000)
        assertEquals(1, down1.size)
        val c1 = (down1[0] as PointerAction.Touch).contacts
        assertEquals(listOf(TouchContact(0, "down", 0.2f, 0.3f)), c1)

        val down2 = engine.onNativeTouch(
            5, 1, listOf(Triple(42, 210f, 310f), Triple(99, 700f, 800f)), 1000, 1000, 1000, 1000
        )
        val c2 = (down2[0] as PointerAction.Touch).contacts
        assertEquals(
            listOf(TouchContact(0, "move", 0.21f, 0.31f), TouchContact(1, "down", 0.7f, 0.8f)),
            c2,
        )

        val up2 = engine.onNativeTouch(
            6, 1, listOf(Triple(42, 220f, 320f), Triple(99, 700f, 800f)), 1000, 1000, 1000, 1000
        )
        val c3 = (up2[0] as PointerAction.Touch).contacts
        assertEquals(
            listOf(TouchContact(0, "move", 0.22f, 0.32f), TouchContact(1, "up", 0.7f, 0.8f)),
            c3,
        )

        val canceled = engine.changeMode(TouchMode.TOUCHPAD)
        assertEquals(1, canceled.size)
        assertEquals(listOf(TouchContact(0, "cancel", 0.22f, 0.32f)), (canceled[0] as PointerAction.Touch).contacts)
    }

    @Test
    fun pointerMovementAndEdgePanRespectKeyboardAndToolbarInsets() {
        val engine = TouchInputEngine(tapSlopPx = 10f, edgeMarginPx = 0f, pointerPanMarginPx = 8f)
        val insets = PointerInsets(top = 80f, bottom = 300f)
        assertEquals(500f to 290f, engine.unobstructedCenter(1000, 800, insets))
        // Degenerate overlapping insets fall back to the full viewport center.
        assertEquals(500f to 400f, engine.unobstructedCenter(1000, 800, PointerInsets(top = 500f, bottom = 500f)))

        // Unzoomed frame: pointer clamps cleanly at toolbar bottom (80) and keyboard top (500).
        engine.onDown(100f, 100f, 0L, 1000, 800, 1000, 800)
        val bottomClamped = engine.onMove(100f, 500f, 1000, 800, 1000, 800, 0.5f to 0.5f, insets)
            .single() as PointerAction.TouchpadMove
        assertEquals(500f / 800f, bottomClamped.y, 0.0001f)
        assertEquals(0f, engine.panY, 0.0001f)
        val topClamped = engine.onMove(100f, 0f, 1000, 800, 1000, 800, bottomClamped.localX to bottomClamped.localY, insets)
            .single() as PointerAction.TouchpadMove
        assertEquals(80f / 800f, topClamped.y, 0.0001f)
        engine.onUp(50L)

        // Zoomed frame (2x): pushing against the keyboard top inset triggers 8px edge-pan.
        engine.onSecondPointerDown(300f, 400f, 700f, 400f, 1000L)
        engine.onTwoFingerMove(100f, 400f, 900f, 400f, 1000, 800, 1000, 800, nowMs = 1016L)
        engine.onTwoFingerUp(1050L)
        val vp = requireNotNull(engine.computeViewport(1000, 800, 1000, 800))
        // Viewport top=-400, height=1600 -> y=480 in screen space is normalized (480+400)/1600 = 0.55.
        val move = engine.moveLocalPointer(0.5f, 0.55f, 0f, 40f, vp, 1000, 800,
            carryCursorWithFrame = false, insets = insets)
        // Visible bottom pan edge is 500 - 8 = 492 -> overflow = 520 - 492 = 28px upward pan.
        assertEquals(-28f, engine.panY, 0.0001f)
        assertEquals(492f, vp.top + engine.panY + move.localY * vp.height, 0.0001f)
    }
}
