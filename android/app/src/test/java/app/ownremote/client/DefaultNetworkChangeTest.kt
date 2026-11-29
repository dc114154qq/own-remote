package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DefaultNetworkChangeTest {
    @Test
    fun initialNetworkOnlySetsBaselineAndDuplicatesDoNotExtendDebounce() {
        val network = DefaultNetworkChange()
        assertFalse(network.observe(null))
        assertTrue(network.observe(1L))
        assertTrue(network.hasPending)
        assertFalse(network.observe(1L))
        assertNull(network.finish())
        assertFalse(network.hasPending)
        assertFalse(network.observe(1L))
        assertTrue(network.observe(2L))
        assertFalse(network.observe(2L))
        assertEquals(2L, network.finish())
        assertNull(network.finish())
    }

    @Test
    fun rapidSwitchBackOrLostDefaultCancelsPendingWhileRetainingBaseline() {
        val network = DefaultNetworkChange()
        network.observe(1L)
        network.finish()
        assertTrue(network.observe(2L))
        assertFalse(network.observe(1L))
        assertFalse(network.hasPending)
        assertNull(network.finish())
        assertTrue(network.observe(2L))
        assertFalse(network.observe(null))
        assertNull(network.finish())
        assertTrue(network.observe(3L))
        assertEquals(3L, network.finish())
    }

    @Test
    fun watcherRestartDoesNotCompareAgainstPriorForegroundLifetime() {
        val network = DefaultNetworkChange()
        network.observe(1L)
        network.finish()
        network.observe(2L)
        network.reset()
        assertNull(network.finish())
        assertTrue(network.observe(2L))
        assertNull(network.finish())
    }
}
