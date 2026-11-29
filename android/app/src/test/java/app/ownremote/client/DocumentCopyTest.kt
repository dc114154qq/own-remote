package app.ownremote.client

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class DocumentCopyTest {
    @Test
    fun revocationDuringReadStopsBeforeWritingTheNextBlock() {
        var allowed = true
        val input = object : ByteArrayInputStream(byteArrayOf(1, 2, 3)) {
            override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
                allowed = false
                return super.read(bytes, offset, length)
            }
        }
        val output = ByteArrayOutputStream()
        assertThrows(IllegalStateException::class.java) { copyDocumentBytes(input, output) { allowed } }
        assertEquals(0, output.size())
    }

    @Test
    fun activeCopyPreservesEveryByteAcrossBlocks() {
        val bytes = ByteArray(190_000) { it.toByte() }
        val output = ByteArrayOutputStream()
        copyDocumentBytes(ByteArrayInputStream(bytes), output) { true }
        assertArrayEquals(bytes, output.toByteArray())
    }
}
