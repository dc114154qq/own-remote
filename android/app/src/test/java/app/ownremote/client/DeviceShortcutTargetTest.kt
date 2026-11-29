package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DeviceShortcutTargetTest {
    private val origin = "https://uu.example.net:9443"
    private val peer = base64(ByteArray(32))
    private val otherPeer = base64(ByteArray(32) { 1 })

    @Test
    fun acceptsOnlyCanonicalOriginsAndPeerKeys() {
        requireNotNull(DeviceShortcutTarget.parse(origin, peer))
        requireNotNull(DeviceShortcutTarget.parse("https://[2001:db8::1]:9443", peer))
        for (invalidOrigin in listOf(
            null, "http://uu.example.net:9443", "https://UU.EXAMPLE.NET:9443", "https://uu.example.net:443",
            "$origin/", "$origin/v1/ws", "$origin?peer=x", "$origin#x", " $origin", "https://user@uu.example.net",
        )) assertNull(DeviceShortcutTarget.parse(invalidOrigin, peer))
        for (invalidPeer in listOf(null, "", "$peer=", peer.dropLast(1), peer.dropLast(1) + "B", "../$peer")) {
            assertNull(DeviceShortcutTarget.parse(origin, invalidPeer))
        }
    }

    @Test
    fun shortcutIdIsStableAndSeparatesServersAndDevices() {
        val id = requireNotNull(DeviceShortcutTarget.parse(origin, peer)).id
        assertEquals(id, requireNotNull(DeviceShortcutTarget.parse(origin, peer)).id)
        assertNotEquals(id, requireNotNull(DeviceShortcutTarget.parse(origin, otherPeer)).id)
        assertNotEquals(id, requireNotNull(DeviceShortcutTarget.parse("https://other.example.net", peer)).id)
        assertEquals(50, id.length)
    }

    @Test
    fun handoffCannotBeConsumedWithoutCurrentOneTimeToken() {
        val target = requireNotNull(DeviceShortcutTarget.parse(origin, peer))
        val handoff = DeviceShortcutHandoff()
        val superseded = handoff.stage(target, 0L)
        val token = handoff.stage(target, 100L)
        assertNull(handoff.consume(null, 101L))
        assertNull(handoff.consume(superseded, 101L))
        assertEquals(target, handoff.consume(token, 101L))
        assertNull(handoff.consume(token, 102L))

        val expired = handoff.stage(target, 200L)
        assertNull(handoff.consume(expired, 30_200L))
    }
}
