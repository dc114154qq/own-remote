package app.ownremote.client

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhysicalKeyboardTest {
    private val emitted = mutableListOf<Pair<String, Boolean>>()
    private val keyboard = PhysicalKeyState { code, down -> emitted.add(code to down) }
    private val first = PhysicalKeySource(1, 31, KeyEvent.KEYCODE_A)
    private val second = PhysicalKeySource(1, 32, KeyEvent.KEYCODE_B)

    private fun key(source: PhysicalKeySource, code: String, down: Boolean, repeat: Boolean = false) =
        keyboard.handle(source, code, down, repeat, enabled = true)

    @Test
    fun duplicateDestinationStaysHeldUntilLastPhysicalSourceEnds() {
        keyboard.setOverrides(mapOf("KeyA" to "ControlLeft", "KeyB" to "ControlLeft"))
        assertTrue(key(first, "KeyA", down = true))
        assertTrue(key(second, "KeyB", down = true))
        assertTrue(key(first, "KeyA", down = false))
        assertEquals(listOf("ControlLeft" to true), emitted)
        assertTrue(key(second, "KeyB", down = false))
        assertEquals(listOf("ControlLeft" to true, "ControlLeft" to false), emitted)
    }

    @Test
    fun changesWhileHeldApplyOnlyToTheNextPress() {
        keyboard.setOverrides(mapOf("KeyA" to "Escape", "Escape" to "F2"))
        assertTrue(key(first, "KeyA", down = true))
        keyboard.setOverrides(emptyMap())
        assertTrue(key(first, "KeyA", down = true, repeat = true))
        assertTrue(key(first, "KeyA", down = false))
        assertTrue(key(first, "KeyA", down = true))
        assertTrue(key(first, "KeyA", down = false))
        assertEquals(listOf("Escape" to true, "Escape" to false, "KeyA" to true, "KeyA" to false), emitted)
    }

    @Test
    fun lostFocusOrPermissionCannotSynthesizeARepeatOrRelease() {
        assertTrue(key(first, "KeyA", down = true))
        keyboard.clear()
        assertFalse(keyboard.handle(second, "KeyB", down = true, repeat = false, enabled = false))
        assertFalse(keyboard.handle(second, "KeyB", down = false, repeat = false, enabled = false))
        assertTrue(key(first, "KeyA", down = true, repeat = true))
        assertTrue(key(first, "KeyA", down = false))
        assertEquals(listOf("KeyA" to true), emitted)
    }

    @Test
    fun nonPhysicalInputUsesOriginalKeyEvenWithARule() {
        keyboard.setOverrides(mapOf("KeyA" to "F2"))
        assertTrue(keyboard.handle(first, "KeyA", down = true, repeat = false, enabled = true, remap = false))
        assertTrue(keyboard.handle(first, "KeyA", down = false, repeat = false, enabled = true, remap = true))
        assertEquals(listOf("KeyA" to true, "KeyA" to false), emitted)
    }

    @Test
    fun unpluggingOneKeyboardPreservesTheSameKeyOnAnother() {
        val third = PhysicalKeySource(2, 31, KeyEvent.KEYCODE_A)
        keyboard.setOverrides(mapOf("KeyB" to "KeyA"))
        key(first, "KeyA", down = true)
        key(second, "KeyB", down = true)
        key(third, "KeyA", down = true)
        keyboard.forgetDevice(1)
        assertEquals(listOf("KeyA" to true), emitted)
        keyboard.forgetDevice(2)
        assertEquals(listOf("KeyA" to true, "KeyA" to false), emitted)
    }

    @Test
    fun rejectedPressDoesNotLeaveStateForLaterRelease() {
        var accept = false
        val keyboard = PhysicalKeyState { code, down ->
            if (accept) emitted.add(code to down) else false
        }
        assertFalse(keyboard.handle(first, "KeyA", down = true, repeat = false, enabled = true))
        accept = true
        assertTrue(keyboard.handle(first, "KeyA", down = false, repeat = false, enabled = true))
        assertTrue(emitted.isEmpty())
    }

    @Test
    fun persistedRulesRejectMalformedPairsButAllowMultipleSources() {
        assertEquals(mapOf("KeyA" to "KeyB", "Escape" to "KeyB"),
            parsePhysicalKeyMap(setOf("KeyA>KeyB", "Escape>KeyB")))
        for (bad in listOf("KeyA>KeyA", "KeyA>KeyC>KeyD", "UnknownKey>Escape", "KeyA>W", "KeyA|KeyB")) {
            assertTrue(parsePhysicalKeyMap(setOf("KeyA>KeyB", bad)).isEmpty())
        }
        assertTrue(parsePhysicalKeyMap(setOf("KeyA>KeyB", "KeyA>KeyC")).isEmpty())
        val overLimit = physicalKeyLabels.keys.filter { it != "Escape" }
            .take(maxPhysicalOverrides + 1).map { "$it>Escape" }.toSet()
        assertTrue(parsePhysicalKeyMap(overLimit).isEmpty())
    }

    @Test
    fun mapsAndroidPhysicalKeyValuesToExistingWireNames() {
        assertEquals("Backspace", physicalKeyCode(KeyEvent.KEYCODE_DEL))
        assertEquals("KeyC", physicalKeyCode(KeyEvent.KEYCODE_C))
        assertEquals("NumpadEnter", physicalKeyCode(KeyEvent.KEYCODE_NUMPAD_ENTER))
        assertEquals("CapsLock", physicalKeyCode(KeyEvent.KEYCODE_CAPS_LOCK))
        assertEquals(null, physicalKeyCode(KeyEvent.KEYCODE_HOME))
    }
}
