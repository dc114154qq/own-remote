package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenModesTest {
    private val state = ScreenModes()
    private val display = "-12345678"
    private val current = ScreenResolution(1920, 1080)
    private val target = ScreenResolution(1280, 960)

    @Test fun `only bounded modes for the current display enter the catalog`() {
        val valid = catalog(choices = listOf(current, target, ScreenResolution(4320, 7680)))
        assertTrue(receiveCatalog(valid))
        assertEquals(current, state.catalog?.current)
        assertEquals(listOf(current, target, ScreenResolution(4320, 7680)), state.catalog?.modes)
        val invalid = listOf(
            catalog().put("display", "567"),
            catalog().put("display", "../display"),
            catalog().put("original", true),
            catalog().put("current", JSONObject.NULL),
            catalog().put("current", JSONObject().put("width", "1920").put("height", 1080)),
            catalog(observed = ScreenResolution(639, 480)),
            catalog(choices = listOf(ScreenResolution(7681, 4320))),
            catalog(choices = listOf(ScreenResolution(7680, 4321))),
            catalog(choices = List(33) { ScreenResolution(1920 + it, 1080) }),
            catalog(choices = listOf(current, current)),
            catalog(choices = emptyList()),
            catalog().put("extra", "field"),
        )
        invalid.forEach { assertFalse(receiveCatalog(it)) }
        assertFalse(state.catalogReceived(valid, 4097, display))
        assertEquals(current, state.catalog?.current)

        val withdrawal = JSONObject().put("type", "screen-mode-list").put("display", "")
            .put("current", JSONObject.NULL).put("original", JSONObject.NULL).put("modes", JSONArray())
        assertTrue(receiveCatalog(withdrawal))
        assertNull(state.catalog)
    }

    @Test fun `matching positive result and fresh catalog are both required before a new frame releases input`() {
        assertTrue(receiveCatalog(catalog()))
        assertFalse(state.start(current, display) { error("no-op was sent") })
        assertFalse(state.start(target, "654") { error("wrong display was used") })
        assertFalse(state.start(ScreenResolution(800, 600), display) { error("unlisted mode was sent") })
        val request = start()
        assertEquals("screen-mode-set", request.getString("type"))
        assertEquals(display, request.getString("display"))
        assertEquals(target.width, request.getInt("width"))
        assertEquals(target.height, request.getInt("height"))
        assertEquals(16, fromBase64(request.getString("request"), 16).size)
        assertTrue(state.blocksInput)
        assertFalse(state.start(target, display) { error("overlapping request was sent") })
        assertNull(receiveResult(result(request, true)))
        assertNull(state.frameReceived(1280, 960))

        assertTrue(receiveCatalog(catalog(observed = target, original = current)))
        assertEquals(current, state.catalog?.original)
        assertNull(receiveResult(result(request, "true")))
        assertNull(receiveResult(result(request, true).put("request", randomId(16))))
        assertNull(receiveResult(result(request, true).put("display", "555")))
        assertEquals(ScreenModeUpdate(ScreenModePhase.WAITING_FOR_FRAME, target), receiveResult(result(request, true)))
        assertNull(receiveResult(result(request, false)))
        assertNull(state.frameReceived(1920, 1080))
        assertTrue(state.blocksInput)
        assertEquals(ScreenModeUpdate(ScreenModePhase.COMPLETE, target), state.frameReceived(640, 480))
        assertFalse(state.blocksInput)
        assertNull(receiveResult(result(request, true)))
    }

    @Test fun `rejection frees the input gate only if geometry did not change`() {
        assertTrue(receiveCatalog(catalog()))
        val denied = start()
        assertEquals(ScreenModeUpdate(ScreenModePhase.REJECTED), receiveResult(result(denied, false)))
        assertFalse(state.blocksInput)
        val next = start()
        assertNull(receiveResult(result(denied, false)))
        assertTrue(receiveCatalog(catalog(observed = target)))
        assertEquals(ScreenModeUpdate(ScreenModePhase.UNCONFIRMED), receiveResult(result(next, false)))
        assertTrue(state.blocksInput)
        assertNull(state.catalog)
    }

    @Test fun `interrupted changes stay blocked until a new session`() {
        assertTrue(receiveCatalog(catalog()))
        val request = start()
        assertEquals(ScreenModeUpdate(ScreenModePhase.UNCONFIRMED), state.interrupt())
        assertNull(state.interrupt())
        assertTrue(receiveCatalog(catalog(observed = target)))
        assertNull(receiveResult(result(request, true)))
        assertNull(state.frameReceived(1280, 960))
        assertTrue(state.blocksInput)
        assertFalse(state.start(current, display) { error("uncertain mode allowed another change") })
    }

    @Test fun `bestAdaptiveMode picks closest aspect ratio and bounded resolution`() {
        val catalog = ScreenModeCatalog(
            display = display,
            current = ScreenResolution(1920, 1080),
            original = null,
            modes = listOf(
                ScreenResolution(3840, 2160),
                ScreenResolution(2560, 1440),
                ScreenResolution(2560, 1600),
                ScreenResolution(1920, 1200),
                ScreenResolution(1920, 1080),
                ScreenResolution(1280, 720),
            ),
        )
        assertEquals(ScreenResolution(1920, 1200), catalog.bestAdaptiveMode(2000, 1250))
        assertEquals(ScreenResolution(1920, 1080), catalog.bestAdaptiveMode(2340, 1080))
        assertNull(catalog.bestAdaptiveMode(0, 1080))
    }

    private fun start(): JSONObject {
        var packet = JSONObject()
        assertTrue(state.start(target, display) { request ->
            packet = request
            true
        })
        return packet
    }

    private fun catalog(observed: ScreenResolution = current, original: ScreenResolution? = null,
        choices: List<ScreenResolution> = listOf(current, target)) = JSONObject()
        .put("type", "screen-mode-list").put("display", display).put("current", mode(observed))
        .put("original", original?.let(::mode) ?: JSONObject.NULL).put("modes", JSONArray(choices.map(::mode)))

    private fun mode(value: ScreenResolution) = JSONObject().put("width", value.width).put("height", value.height)

    private fun result(request: JSONObject, ok: Any) = JSONObject().put("type", "screen-mode-result")
        .put("display", display).put("request", request.getString("request")).put("ok", ok)

    private fun receiveCatalog(message: JSONObject) = state.catalogReceived(message, message.toString().length, display)
    private fun receiveResult(message: JSONObject) = state.resultReceived(message, message.toString().length, display)
}
