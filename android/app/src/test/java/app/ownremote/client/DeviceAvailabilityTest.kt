package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceAvailabilityTest {
    @Test fun pairedCardIsActionableBeforeNetworkButNeverClaimsLivePresence() {
        for (stale in listOf(false, true)) {
            val card = deviceAvailability(cached = true, online = stale, paired = true)
            assertEquals(DeviceAvailability.PAIRED, card)
            assertTrue(card.canTap)
            assertFalse(deviceAvailability(cached = true, online = stale, paired = false).canTap)
        }
    }

    @Test fun serverOfflineOverridesSavedGrantAndOnlineAllowsPairing() {
        for (paired in listOf(false, true)) {
            val offline = deviceAvailability(false, false, paired)
            assertEquals(DeviceAvailability.OFFLINE, offline)
            assertFalse(offline.canTap)
            assertEquals(DeviceAvailability.ONLINE, deviceAvailability(false, true, paired))
        }
    }
}
