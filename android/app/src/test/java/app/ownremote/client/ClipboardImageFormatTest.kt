package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.ByteArrayInputStream
import java.nio.ByteBuffer

class ClipboardImageFormatTest {
    @Test
    fun pngHeaderRejectsUnrecognizedOversizedAndTruncatedDimensions() {
        val valid = pngHeader(2048, 512)
        assertEquals(2048 to 512, clipboardPngDimensions(valid))
        assertNull(clipboardPngDimensions(valid.copyOf(44)))
        assertNull(clipboardPngDimensions(valid.clone().apply { this[0] = 0 }))
        assertNull(clipboardPngDimensions(valid.clone().apply { this[12] = 0 }))
        assertNull(clipboardPngDimensions(pngHeader(2049, 512)))
        assertEquals(2000 to 2000, clipboardPngDimensions(pngHeader(2000, 2000)))
        assertNull(clipboardPngDimensions(pngHeader(2000, 2001)))
        assertNull(clipboardPngDimensions(pngHeader(2048, 2048)))
        assertNull(clipboardPngDimensions(pngHeader(2048, 0)))
        assertNull(clipboardPngDimensions(pngHeader(2048, -1)))
        assertNull(clipboardPngDimensions(valid.copyOf(clipboardImageMaxBytes + 1)))
    }

    @Test
    fun clipboardReadStopsAtTheCompressedByteLimit() {
        assertEquals(clipboardImageMaxBytes,
            readClipboardImageBytes(ByteArrayInputStream(ByteArray(clipboardImageMaxBytes))).size)
        assertThrows(IllegalStateException::class.java) {
            readClipboardImageBytes(ByteArrayInputStream(ByteArray(clipboardImageMaxBytes + 1)))
        }
    }

    private fun pngHeader(width: Int, height: Int): ByteArray =
        ByteBuffer.allocate(45).put(byteArrayOf(-119, 80, 78, 71, 13, 10, 26, 10))
            .putInt(13).putInt(0x49484452).putInt(width).putInt(height).array()
}
