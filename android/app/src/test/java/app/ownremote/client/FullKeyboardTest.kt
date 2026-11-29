package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FullKeyboardTest {
    @Test
    fun allPagesContainOnlySupportedWindowsKeyCodes() {
        assertEquals(3, FullKeyboardLayout.pages.size)
        assertTrue(FullKeyboardLayout.allKeysValid())
        val mainCodes = FullKeyboardLayout.pages[FullKeyboardPage.MAIN]!!.flatten().map { it.code }.toSet()
        assertTrue("KeyQ" in mainCodes)
        assertTrue("Escape" in mainCodes)
        assertTrue("ControlLeft" in mainCodes)
        assertTrue("ArrowUp" in mainCodes)

        val numCodes = FullKeyboardLayout.pages[FullKeyboardPage.NUMPAD]!!.flatten().map { it.code }.toSet()
        assertTrue("Numpad0" in numCodes)
        assertTrue("Numpad9" in numCodes)
        assertTrue("NumpadEnter" in numCodes)
        assertTrue("NumLock" in numCodes)

        val funcCodes = FullKeyboardLayout.pages[FullKeyboardPage.FUNC]!!.flatten().map { it.code }.toSet()
        for (i in 1..12) assertTrue("F$i" in funcCodes)
        assertTrue("PrintScreen" in funcCodes)
        assertTrue("Insert" in funcCodes)
    }
}
