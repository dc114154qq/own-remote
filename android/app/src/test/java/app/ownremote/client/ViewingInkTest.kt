package app.ownremote.client

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ViewingInkTest {
    private val request = "a".repeat(32)
    private val epoch = "b".repeat(32)
    private val monitor = "-638123456"
    private val sent = mutableListOf<JSONObject>()
    private var blocked = false
    private val ink = ViewingInk({ request }) {
        if (blocked) false else sent.add(it)
    }

    @Test
    fun keepsOnlyTheLatestSnapshotUnderRateLimitAndBackpressure() {
        ink.start(monitor, 0)
        assertEquals(800L, ink.flush(0))
        assertEquals("view-ink-hello", sent.single().getString("type"))
        ink.update(listOf(InkPoint(0f, 0f)))
        assertTrue(ink.receiveReady(ready(), monitor, 50))
        assertNull(ink.flush(50))
        assertEquals(1, sent.last().getInt("seq"))
        ink.update(listOf(InkPoint(.5f, .5f)))
        assertEquals(75L, ink.flush(100))
        ink.update(listOf(InkPoint(1f, 1f)))
        blocked = true
        assertEquals(125L, ink.flush(175))
        ink.update(emptyList())
        blocked = false
        assertNull(ink.flush(300))
        assertEquals(3, sent.size)
        assertEquals(2, sent.last().getInt("seq"))
        assertEquals(0, sent.last().getJSONArray("points").length())
        assertNull(ink.flush(425))
    }

    @Test
    fun checksRequestEpochAndDisplayAndRejectsLateReplies() {
        ink.start(monitor, 0)
        assertFalse(ink.receiveReady(ready(), monitor, 0))
        ink.flush(0)
        assertFalse(ink.receiveReady(ready().put("request", epoch), monitor, 1))
        assertFalse(ink.receiveReady(ready().put("epoch", "invalid"), monitor, 1))
        assertFalse(ink.receiveReady(ready().put("display", "123"), monitor, 1))
        assertFalse(ink.receiveReady(ready(), "123", 1))
        assertFalse(ink.receiveReady(ready(), monitor, 5000))
        assertNull(ink.flush(5000))
        assertEquals("view-ink-end", sent.last().getString("type"))
        assertFalse(ink.receiveReady(ready(), monitor, 5001))
        ink.update(listOf(InkPoint(0f, 0f)))
        assertNull(ink.flush(5002))
        assertEquals(2, sent.size)
    }

    @Test
    fun retriesTheSameHandshakeTokenAtMostThreeTimesAndStopsOnAReply() {
        ink.start(monitor, 0)
        assertEquals(800L, ink.flush(0))
        assertEquals(1L, ink.flush(799))
        assertEquals(800L, ink.flush(800))
        assertEquals(3400L, ink.flush(1600))
        assertEquals(1000L, ink.flush(4000))
        assertEquals(listOf(request, request, request), sent.map { it.getString("request") })
        assertTrue(ink.receiveReady(ready(), monitor, 4100))
        assertNull(ink.flush(4200))
        assertEquals(3, sent.size)
    }

    @Test
    fun ignoresStaleStopAndDropsQueuedPointsForTheCurrentStop() {
        ink.start(monitor, 0)
        ink.flush(0)
        assertTrue(ink.receiveReady(ready(), monitor, 1))
        assertFalse(ink.receiveReady(ready(), monitor, 2))
        val stop = JSONObject().put("v", 1).put("request", epoch)
        assertFalse(ink.receiveStop(stop))
        ink.update(listOf(InkPoint(.1f, .2f)))
        assertTrue(ink.receiveStop(stop.put("request", request)))
        assertNull(ink.flush(4))
        assertEquals(1, sent.size)
    }

    @Test
    fun preservesStrokeEndpointsAndACornerWhenReducingLongTrails() {
        val stroke = (0..2000).map { i ->
            if (i <= 1000) InkPoint(i / 1000f, 0f) else InkPoint(1f, (i - 1000) / 1000f)
        }
        val points = quantizedInk(stroke)
        assertTrue(points.length() in 3..128)
        val pairs = (0 until points.length()).map { points.getJSONArray(it).let { it.getInt(0) to it.getInt(1) } }
        assertEquals(0 to 0, pairs.first())
        assertTrue(4095 to 0 in pairs)
        assertEquals(4095 to 4095, pairs.last())
    }

    @Test
    fun quantizesAndBoundsCoordinatesBeforeSending() {
        val points = quantizedInk(listOf(InkPoint(-1f, .5f), InkPoint(-1f, .5f),
            InkPoint(Float.NaN, 0f), InkPoint(2f, 1f)))
        assertEquals("[[0,2048],[4095,4095]]", points.toString())
    }

    private fun ready() = JSONObject().put("v", 1).put("request", request).put("epoch", epoch).put("display", monitor)
}
