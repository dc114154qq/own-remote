package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MiniWindowTest {
    @Test fun `remote actions are scoped to one pinned entry and session`() {
        val window = MiniWindow()
        val first = checkNotNull(window.begin("first"))
        assertNull(window.begin("second"))
        assertEquals(16, fromBase64(first.token, 16).size)
        assertFalse(window.accepts(first.session, first.token, pinned = false))
        assertFalse(window.accepts("second", first.token, pinned = true))
        assertFalse(window.accepts(first.session, null, pinned = true))
        assertTrue(window.accepts(first.session, first.token, pinned = true))
        assertEquals(first, window.clear())
        assertFalse(window.accepts(first.session, first.token, pinned = true))
        val reopened = checkNotNull(window.begin("first"))
        assertNotEquals(first.token, reopened.token)
        assertFalse(window.accepts(reopened.session, first.token, pinned = true))
        assertTrue(window.accepts(reopened.session, reopened.token, pinned = true))
    }

    @Test fun `picture-in-picture ratio stays within Android window limits`() {
        assertEquals(16 to 9, miniWindowAspect(0, 0))
        assertEquals(1920 to 1080, miniWindowAspect(1920, 1080))
        assertEquals(1080 to 1920, miniWindowAspect(1080, 1920))
        assertEquals(239 to 100, miniWindowAspect(4000, 1000))
        assertEquals(100 to 239, miniWindowAspect(1000, 4000))
        assertEquals(239 to 100, miniWindowAspect(2390, 1000).let { (w, h) -> w / 10 to h / 10 })
        assertEquals(239 to 100, miniWindowAspect(Int.MAX_VALUE, 1))
    }
}
