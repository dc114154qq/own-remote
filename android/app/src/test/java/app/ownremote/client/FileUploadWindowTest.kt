package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FileUploadWindowTest {
    @Test
    fun eightChunksFitBeforeTheFirstAcknowledgmentAndOnlyAcknowledgedSpaceIsReused() {
        val chunk = FileUploadWindow.chunkSize
        val window = FileUploadWindow(20L * chunk, 0)
        repeat(8) {
            assertEquals(chunk, window.nextChunkSize())
            window.markSent(chunk)
        }
        assertEquals(8L * chunk, window.sent)
        assertEquals(0, window.nextChunkSize())
        assertFalse(window.acknowledge(9L * chunk))
        assertFalse(window.acknowledge(1))
        assertTrue(window.acknowledge(2L * chunk))
        assertFalse(window.acknowledge(chunk.toLong()))
        assertFalse(window.acknowledge(2L * chunk))
        repeat(2) { window.markSent(chunk) }
        assertEquals(0, window.nextChunkSize())
    }

    @Test
    fun resumedChunkBoundariesAreRelativeToTheSavedOffsetAndIncludeTheShortFinalChunk() {
        val chunk = FileUploadWindow.chunkSize.toLong()
        val size = 2 * chunk + 23
        val window = FileUploadWindow(size, 17)
        window.markSent(window.nextChunkSize())
        assertFalse(window.acknowledge(chunk))
        assertTrue(window.acknowledge(chunk + 17))
        window.markSent(window.nextChunkSize())
        assertFalse(window.acknowledge(size))
        assertEquals(6, window.nextChunkSize())
        window.markSent(6)
        assertTrue(window.allSent)
        assertTrue(window.acknowledge(size))
        assertEquals(0, window.nextChunkSize())
        assertTrue(FileUploadWindow(size, size).allSent)
        assertTrue(FileUploadWindow(0, 0).allSent)
    }
}
