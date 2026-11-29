package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteKeyboardTest {
    @Test
    fun normalizesModifiersBeforeOnePrimaryKey() {
        assertEquals(listOf("ControlLeft", "KeyC"), normalizeChord(listOf("KeyC", "ControlLeft", "ControlLeft")))
        assertEquals(listOf("MetaLeft"), normalizeChord(listOf("MetaLeft")))
        assertEquals(listOf("AltLeft", "Tab"), normalizeChord(listOf("AltLeft", "Tab")))
        assertNull(normalizeChord(listOf("ControlLeft", "AltLeft")))
        assertNull(normalizeChord(listOf("ControlLeft", "KeyA", "KeyB")))
        assertNull(normalizeChord(listOf("ControlLeft", "AltLeft", "ShiftLeft", "MetaLeft", "Tab")))
    }

    @Test
    fun refusesSecureAttentionChordAndMalformedKeys() {
        assertNull(normalizeChord(listOf("ControlRight", "AltLeft", "Delete")))
        assertNull(normalizeChord(listOf("ControlLeft", "key|bad")))
        assertNull(normalizeChord(emptyList()))
        assertEquals(listOf("ShiftLeft", "Delete"), normalizeChord(listOf("ShiftLeft", "Delete")))
    }

    @Test
    fun onlyStandaloneImeNewlineSequencesRepresentEnter() {
        assertTrue(isImeEnterCommit("\n"))
        assertTrue(isImeEnterCommit("\r"))
        assertTrue(isImeEnterCommit("\r\n"))
        assertFalse(isImeEnterCommit(""))
        assertFalse(isImeEnterCommit("\n\n"))
        assertFalse(isImeEnterCommit("中文\n下一行"))
    }

    @Test
    fun preservesCommittedChineseAndSurrogatePairsAcrossChunks() {
        val text = "中".repeat(511) + "🌙" + "文".repeat(700)
        val chunks = committedTextChunks(text)
        assertEquals(text, chunks.joinToString(""))
        assertEquals(511, chunks.first().length)
        assertTrue(chunks.all { it.length <= 512 && !it.first().isLowSurrogate() && !it.last().isHighSurrogate() })
        assertTrue(committedTextChunks("").isEmpty())
    }

    @Test
    fun preferredDisplayNormalizationRejectsBlankControlCharsAndOversizedIds() {
        assertEquals("2704227357", normalizePreferredDisplay(" 2704227357 "))
        assertNull(normalizePreferredDisplay(null))
        assertNull(normalizePreferredDisplay(""))
        assertNull(normalizePreferredDisplay("   "))
        assertNull(normalizePreferredDisplay("bad\nid"))
        assertNull(normalizePreferredDisplay("x".repeat(65)))
    }
}
