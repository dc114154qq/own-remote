package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectIceTest {
    private val host = "candidate:1 1 udp 2113937151 192.168.1.2 54321 typ host"
    private val reflexive = "candidate:2 1 UDP 1686052607 203.0.113.1 34567 typ srflx raddr 192.168.1.2 rport 54321"
    private val relay = "candidate:3 1 udp 41819902 203.0.113.2 49160 typ relay raddr 203.0.113.1 rport 34567"
    private val tcp = "candidate:4 1 TCP 1518280447 abcd.local 9 typ host tcptype active"

    @Test
    fun directOnlyRequiresTheSignedBooleanEcho() {
        assertTrue(validDirectOnlyAnswer(true, true))
        assertTrue(validDirectOnlyAnswer(false, false))
        assertTrue(validDirectOnlyAnswer(false, null))
        assertFalse(validDirectOnlyAnswer(true, null))
        assertFalse(validDirectOnlyAnswer(true, false))
        assertFalse(validDirectOnlyAnswer(true, "true"))
        assertFalse(validDirectOnlyAnswer(true, 1))
        assertFalse(validDirectOnlyAnswer(false, true))
        assertFalse(validDirectOnlyAnswer(false, "false"))
    }

    @Test
    fun selectsOnlyDirectUdpCandidateTypes() {
        assertTrue(isDirectUdpCandidate(host))
        assertTrue(isDirectUdpCandidate(reflexive))
        assertTrue(isDirectUdpCandidate(host.replace("typ host", "typ prflx")))
        assertFalse(isDirectUdpCandidate(relay))
        assertFalse(isDirectUdpCandidate(tcp))
        assertFalse(isDirectUdpCandidate(host.replace("typ host", "typ invalid")))
        assertFalse(isDirectUdpCandidate("candidate:1 1 udp"))
    }

    @Test
    fun sdpRemovesRelayTcpAndUnusableEndpointsWithoutChangingTheOtherLines() {
        val lines = listOf("v=0", "a=$host", "a=$relay", "a=$tcp", "a=$reflexive",
            "a=${host.replace("192.168.1.2", "198.18.0.8")}", "a=end-of-candidates")
        val expected = listOf("v=0", "a=$host", "a=$reflexive", "a=end-of-candidates")
        for (separator in listOf("\r\n", "\n")) {
            assertEquals(expected.joinToString(separator, postfix = separator),
                directUdpSdp(lines.joinToString(separator, postfix = separator)))
        }
        assertEquals("v=0\r\n", directUdpSdp("v=0\r\na=$relay"))
    }

    @Test
    fun allSelectedTransportsMustHaveConfirmedDirectUdpPairs() {
        val local = CandidateRoute("host", "udp", null)
        val remote = CandidateRoute("prflx", "udp", null)
        val good = local to remote
        assertEquals(DirectPathVerification.VERIFIED, verifyDirectPath(listOf(good)))
        assertEquals(DirectPathVerification.PENDING, verifyDirectPath(emptyList()))
        assertEquals(DirectPathVerification.PENDING, verifyDirectPath(listOf(local to null)))
        assertEquals(DirectPathVerification.PENDING, verifyDirectPath(listOf(good, local to remote.copy(protocol = null))))
        assertEquals(DirectPathVerification.REJECTED, verifyDirectPath(listOf(good, local to remote.copy(type = "relay"))))
        assertEquals(DirectPathVerification.REJECTED, verifyDirectPath(listOf(good, local to remote.copy(protocol = "tcp"))))
        assertEquals(DirectPathVerification.REJECTED, verifyDirectPath(listOf(local to remote.copy(relayProtocol = "udp"))))
    }

    @Test
    fun relayRequiresUdpCandidatesOnBothSides() {
        assertTrue(isRelayUdpCandidate(relay))
        assertFalse(isRelayUdpCandidate(host))
        assertFalse(isRelayUdpCandidate(relay.replace(" udp ", " tcp ")))
        assertEquals("v=0\r\na=$relay\r\n", directUdpSdp("v=0\r\na=$host\r\na=$relay\r\n", relay = true))
        val udpRelay = CandidateRoute("relay", "udp", "udp")
        val tlsRelay = CandidateRoute("relay", "udp", "tls")
        assertEquals(DirectPathVerification.VERIFIED, verifyDirectPath(listOf(udpRelay to tlsRelay), relay = true))
        assertEquals(DirectPathVerification.PENDING, verifyDirectPath(listOf(udpRelay to null), relay = true))
        assertEquals(DirectPathVerification.REJECTED,
            verifyDirectPath(listOf(udpRelay to CandidateRoute("host", "udp", null)), relay = true))
    }
}
