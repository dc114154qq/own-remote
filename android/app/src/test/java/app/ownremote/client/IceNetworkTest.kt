package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Test

class IceNetworkTest {
    @Test
    fun usesOnlyTheSelectedHostsStunEndpoint() {
        assertEquals(emptyList<String>(), stunUrls(""))
        assertEquals(listOf("stun:signal.example.com:3478"), stunUrls("https://signal.example.com:9443"))
        assertEquals(listOf("stun:[2001:db8::10]:3478"), stunUrls("https://[2001:db8::10]:9443"))
    }

    @Test
    fun dropsUnusableCandidateAddressesAndIgnoresRelatedAddress() {
        assertEquals(true, isUnusableIceCandidate("candidate:1 1 udp 2122260223 198.18.0.1 50000 typ host"))
        assertEquals(false, isUnusableIceCandidate("candidate:2 1 udp 1686052607 198.51.100.41 60583 typ srflx raddr 198.18.0.1 rport 60087"))
        assertEquals(false, isUnusableIceCandidate("candidate:3 1 udp 1686052607 198.51.100.42 59834 typ srflx raddr 192.168.20.14 rport 59834"))
        assertEquals(false, isUnusableIceCandidate("candidate:4 1 udp 1686052607 198.51.100.42 59834 typ srflx raddr 0.0.0.0 rport 0"))
        assertEquals(false, isUnusableIceCandidate("candidate:5 1 udp 41885439 198.51.100.41 49160 typ relay raddr 198.18.0.1 rport 60000"))
        assertEquals(false, isUnusableIceCandidate("candidate:6 1 udp 1686052607 198.51.100.42 59834 typ prflx raddr 169.254.1.2 rport 59834"))
        assertEquals(true, isUnusableIceCandidate("candidate:7 1 udp 1686052607 198.19.1.2 59834 typ srflx raddr 192.168.0.5 rport 59834"))
        assertEquals(true, isUnusableIceCandidate("candidate:8 1 udp 41885439 127.0.0.1 49160 typ relay"))
    }

    @Test
    fun supportsIpv6MdnsAndRejectsMalformedNumericAndMappedFake() {
        fun rejected(addr: String) = isUnusableIceCandidate("candidate:1 1 udp 2122260223 $addr 50000 typ host")
        assertEquals(true, rejected("::ffff:198.18.0.56"))
        assertEquals(true, rejected("::ffff:c612:38"))
        assertEquals(true, rejected("::ffff:127.0.0.1"))
        assertEquals(true, rejected("0:0:0:0:0:0:0:1"))
        assertEquals(true, rejected("fea1::1%wlan0"))
        assertEquals(true, rejected("2606::4700::1111"))
        assertEquals(true, rejected("198.18.256.1"))
        assertEquals(false, rejected("192.168.31.2"))
        assertEquals(false, rejected("fd12:3456::1"))
        assertEquals(false, rejected("2001:db8::2d"))
        assertEquals(false, rejected("uuid.local"))
    }
}
