package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteAppsTest {
    private val apps = RemoteApps()
    private val calculator = RemoteApp("AAAAAAAAAAAAAAAAAAAAAA", "计算器 🔢")
    private val editor = RemoteApp("AAAAAAAAAAAAAAAAAAAAAQ", "编辑器")

    @Test fun `catalog contains only bounded labels and canonical opaque ids`() {
        assertNull(apps.catalog)
        assertEquals("remote-apps-request", apps.catalogRequest().getString("type"))
        assertEquals(1, apps.catalogRequest().getInt("version"))
        val valid = catalog(calculator, editor)
        assertTrue(apps.receiveCatalog(valid, valid.size()))
        assertFalse(apps.receiveCatalog(valid, valid.size()))
        assertEquals(listOf(calculator, editor), apps.catalog)

        val invalid = listOf(
            catalog(calculator, calculator),
            catalog(*Array(17) { editor.copy(id = randomId(16)) }),
            catalog(calculator.copy(id = "AAAAAAAAAAAAAAAAAAAAAB")),
            catalog(calculator.copy(id = calculator.id + "=")),
            catalog(calculator.copy(label = "a".repeat(63) + "🔢")),
            catalog(calculator.copy(label = "　")),
            catalog(calculator.copy(label = "calc\napp")),
            catalog(calculator.copy(label = "calc\u202Eapp")),
            catalog(calculator.copy(label = "calc\uDB40\uDC01app")),
            catalog(calculator.copy(label = "calc\uDB40app")),
            catalog(calculator).put("version", "1"),
            catalog(calculator).put("version", 2),
            catalog(calculator).apply { getJSONArray("apps").getJSONObject(0).put("path", "C:/app.exe") },
        )
        invalid.forEach { assertFalse(apps.receiveCatalog(it, it.size())) }
        assertFalse(apps.receiveCatalog(valid, maxRemoteAppMessage + 1))
        assertEquals(listOf(calculator, editor), apps.catalog)

        val empty = catalog()
        assertTrue(apps.receiveCatalog(empty, empty.size()))
        assertEquals(emptyList<RemoteApp>(), apps.catalog)
    }

    @Test fun `launch is single pending and only exact boolean result completes it`() {
        val valid = catalog(calculator)
        apps.receiveCatalog(valid, valid.size())
        var sent = JSONObject()
        assertFalse(apps.start(editor, 1L) { error("unlisted app was sent") })
        assertFalse(apps.start(calculator, 1L) { false })
        assertTrue(apps.start(calculator, 1L) { sent = it; true })
        assertFalse(apps.start(calculator, 2L) { error("second pending app was sent") })
        assertEquals(3, sent.length())
        assertEquals("remote-app-launch", sent.getString("type"))
        assertEquals(calculator.id, sent.getString("app"))
        val request = sent.getString("request")
        assertEquals(22, request.length)
        assertEquals(16, fromBase64(request, 16).size)

        val validResult = result(calculator.id, request, true)
        val invalid = listOf(result(editor.id, request, true), result(calculator.id, editor.id, true),
            result(calculator.id, request, "true"), result(calculator.id, request, true).put("path", "C:/app.exe"))
        invalid.forEach { assertNull(apps.receiveResult(it, it.size(), 2L)) }
        assertNull(apps.receiveResult(validResult, maxRemoteAppMessage + 1, 2L))
        assertEquals(RemoteAppOutcome.STARTED, apps.receiveResult(validResult, validResult.size(), 2L))
        assertNull(apps.receiveResult(validResult, validResult.size(), 3L))

        assertTrue(apps.start(calculator, 4L) { sent = it; true })
        assertNotEquals(request, sent.getString("request"))
        val rejection = result(calculator.id, sent.getString("request"), false)
        assertEquals(RemoteAppOutcome.REJECTED, apps.receiveResult(rejection, rejection.size(), 5L))
    }

    @Test fun `expired or reset launches cannot be replayed`() {
        val valid = catalog(calculator)
        apps.receiveCatalog(valid, valid.size())
        var sent = JSONObject()
        assertTrue(apps.start(calculator, 1L) { sent = it; true })
        val late = result(calculator.id, sent.getString("request"), true)
        assertEquals(RemoteAppOutcome.TIMED_OUT, apps.receiveResult(late, late.size(), 1L + remoteAppTimeoutMillis))
        assertFalse(apps.timeout())

        assertTrue(apps.start(calculator, 2L + remoteAppTimeoutMillis) { sent = it; true })
        val dropped = result(calculator.id, sent.getString("request"), true)
        assertTrue(apps.reset())
        assertFalse(apps.reset())
        assertNull(apps.catalog)
        assertNull(apps.receiveResult(dropped, dropped.size(), 3L + remoteAppTimeoutMillis))
        assertFalse(apps.start(calculator, 4L + remoteAppTimeoutMillis) { error("reset app was sent") })
    }

    private fun catalog(vararg apps: RemoteApp) = JSONObject().put("type", "remote-apps").put("version", 1)
        .put("apps", JSONArray(apps.map { JSONObject().put("id", it.id).put("label", it.label) }))

    private fun result(app: String, request: String, ok: Any) = JSONObject().put("type", "remote-app-result")
        .put("app", app).put("request", request).put("ok", ok)

    private fun JSONObject.size(): Int = toString().toByteArray(Charsets.UTF_8).size
}
