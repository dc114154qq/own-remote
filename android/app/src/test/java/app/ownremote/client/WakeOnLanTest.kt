package app.ownremote.client

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WakeOnLanTest {
    @Test
    fun buildsValid102ByteMagicPacket() {
        assertEquals("AA:BB:CC:DD:EE:FF", WakeOnLan.normalizeMac("aa-bb-cc-dd-ee-ff"))
        assertNull(WakeOnLan.normalizeMac("00:00:00:00:00:00"))
        assertNull(WakeOnLan.normalizeMac("FF:FF:FF:FF:FF:FF"))
        assertNull(WakeOnLan.normalizeMac("invalid"))

        val packet = WakeOnLan.buildMagicPacket("12:34:56:78:9a:bc")
        assertEquals(102, packet.size)
        val header = ByteArray(6) { 0xFF.toByte() }
        assertArrayEquals(header, packet.copyOfRange(0, 6))
        val mac = byteArrayOf(0x12, 0x34, 0x56, 0x78, 0x9A.toByte(), 0xBC.toByte())
        for (i in 0 until 16) {
            assertArrayEquals(mac, packet.copyOfRange(6 + i * 6, 12 + i * 6))
        }
    }
}
