package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StreamTimingTest {
    @Test
    fun recentIceRttRequiresNewResponsesOnTheSamePair() {
        val first = IceProbeSample("selected", 20, 1.0)
        val later = first.copy(responses = 22, totalSeconds = 1.12)
        assertNull(iceProbeWindow(null, first))
        assertNull(iceProbeWindow(first, first))
        assertNull(iceProbeWindow(first, later.copy(pair = "replacement")))
        assertNull(iceProbeWindow(first, later.copy(totalSeconds = 0.5)))
        assertEquals(IceProbeWindow(60, 2), iceProbeWindow(first, later))
    }
    @Test
    fun labelsSelectedPairsWithoutDisclosingAddresses() {
        val host = CandidateRoute("host", "udp", null)
        val public = CandidateRoute("srflx", "udp", null)
        val tlsRelay = CandidateRoute("relay", "udp", "tls")
        val remoteRelay = CandidateRoute("relay", "udp", null)
        assertEquals("P2P 直连 UDP", describeRoute(host, host))
        assertEquals("P2P 直连 UDP", describeRoute(host, public))
        assertEquals("公网直连 UDP", describeRoute(public, public))
        assertEquals("中继 TLS", describeRoute(tlsRelay, public))
        assertEquals("中继", describeRoute(host, remoteRelay))
        assertEquals("已连接", describeRoute(host, null))
    }

    @Test
    fun labelsPrivateHostAndPeerReflexiveAsLanButDoesNotRelabelServerReflexiveOrRelay() {
        val host = CandidateRoute("host", "udp", null, CandidateAddress.PRIVATE)
        val peerReflexive = host.copy(type = "prflx")
        val serverReflexive = host.copy(type = "srflx")
        val relay = CandidateRoute("relay", "udp", "tls", CandidateAddress.PRIVATE)
        assertEquals("局域网直连 UDP", describeRoute(host, peerReflexive))
        assertEquals("局域网直连 UDP", describeRoute(peerReflexive, host))
        assertEquals("P2P 直连 UDP", describeRoute(host, peerReflexive.copy(address = CandidateAddress.UNKNOWN)))
        assertEquals("P2P 直连 UDP", describeRoute(host, peerReflexive.copy(address = CandidateAddress.PUBLIC)))
        assertEquals("P2P 直连 UDP", describeRoute(host, serverReflexive))
        assertEquals("局域网直连 UDP", describeRoute(host, host.copy(address = CandidateAddress.MDNS)))
        assertEquals("P2P 直连 UDP", describeRoute(host.copy(address = CandidateAddress.MDNS), peerReflexive))
        assertEquals("公网直连 UDP", describeRoute(host.copy(address = CandidateAddress.PUBLIC),
            peerReflexive.copy(address = CandidateAddress.PUBLIC)))
        assertEquals("中继 TLS", describeRoute(host, relay))
    }

    @Test
    fun distinguishesPrivateMdnsAndPublicNumericAddressesWithoutResolution() {
        assertEquals(CandidateAddress.PRIVATE, classifyCandidateAddress("192.168.31.2"))
        assertEquals(CandidateAddress.PRIVATE, classifyCandidateAddress("::ffff:172.16.1.1"))
        assertEquals(CandidateAddress.PRIVATE, classifyCandidateAddress("fd00::a"))
        assertEquals(CandidateAddress.PRIVATE, classifyCandidateAddress("fe80::a%wlan0"))
        // Known public resolver address literals. This classifier performs no network requests.
        assertEquals(CandidateAddress.PUBLIC, classifyCandidateAddress("8.8.8.8"))
        assertEquals(CandidateAddress.PUBLIC, classifyCandidateAddress("9.9.9.9"))
        assertEquals(CandidateAddress.UNKNOWN, classifyCandidateAddress("198.51.100.46"))
        // Synthetic address in the unallocated 2000::/8 range to exercise the global format.
        assertEquals(CandidateAddress.PUBLIC, classifyCandidateAddress("2000:ffff::30"))
        assertEquals(CandidateAddress.MDNS, classifyCandidateAddress("opaque.LoCaL."))
        assertEquals(CandidateAddress.UNKNOWN, classifyCandidateAddress("198.18.0.56"))
        assertEquals(CandidateAddress.UNKNOWN, classifyCandidateAddress("100.64.1.2"))
        assertEquals(CandidateAddress.UNKNOWN, classifyCandidateAddress("2001:db8::1"))
        assertEquals(CandidateAddress.UNKNOWN, classifyCandidateAddress("9999:bad::malformed"))
        assertEquals(CandidateAddress.UNKNOWN, classifyCandidateAddress("example.com"))
    }

    @Test
    fun reportsIceAddressFamiliesWithoutTreatingHostnamesAsIpv4() {
        assertEquals(IceAddressFamily.IPV4, iceAddressFamily("192.168.0.1"))
        assertEquals(IceAddressFamily.IPV6, iceAddressFamily("2001:db8::30"))
        assertEquals(IceAddressFamily.IPV6, iceAddressFamily("fe80::1%7"))
        assertEquals(IceAddressFamily.IPV4, iceAddressFamily("::ffff:192.168.0.1"))
        assertEquals(IceAddressFamily.UNKNOWN, iceAddressFamily("300.10.1.2"))
        assertEquals(IceAddressFamily.UNKNOWN, iceAddressFamily("private.local"))
        assertEquals(IceAddressFamily.UNKNOWN, iceAddressFamily("9999:bad::malformed"))
    }

    @Test
    fun reportsInboundAndOutboundIceEvidenceIndependently() {
        val pairs = listOf(
            mapOf("requestsSent" to 21L, "responsesReceived" to 0L, "requestsReceived" to 1L, "responsesSent" to 1L),
            mapOf("requestsSent" to 6L, "responsesReceived" to 0L, "requestsReceived" to 4L, "responsesSent" to 0L),
        )
        assertEquals("IPv6 检查 2 对，有应答 0 对，收到请求 2 对，已回包 1 对", publicIpv6CheckSummary(pairs))
    }

    @Test
    fun distinguishesAbsentAndPartialIceEvidenceFromExplicitZero() {
        val pairs = listOf(
            mapOf("requestsSent" to 0L, "responsesReceived" to -1L, "requestsReceived" to 2L, "responsesSent" to 0L),
            mapOf("requestsSent" to 0L, "requestsReceived" to Double.NaN),
        )
        assertEquals("IPv6 检查 0 对，有应答 未知，收到请求 至少 1 对，已回包 未知", publicIpv6CheckSummary(pairs))
        assertEquals("IPv6 检查 0 对，有应答 0 对，收到请求 0 对，已回包 0 对", publicIpv6CheckSummary(emptyList()))
    }

    @Test
    fun computesWindowedDecodeAndDroppedFramesFromCounters() {
        val previous = VideoTimings(100, 1.2, 2)
        val current = VideoTimings(150, 1.7, 4)
        assertEquals(10.0, recentDecodeMillis(previous, current)!!, 0.001)
        assertEquals(2L, recentDroppedFrames(previous, current))
        assertNull(recentDecodeMillis(null, current))
        assertNull(recentDecodeMillis(current, previous))
        assertNull(recentDroppedFrames(current, previous))
        assertNull(recentDecodeMillis(current, current.copy(totalDecodeSeconds = 2.0)))
        assertNull(recentDecodeMillis(previous, current.copy(totalDecodeSeconds = null)))
        assertNull(recentDroppedFrames(previous, current.copy(framesDropped = null)))
    }

    @Test
    fun usesEmittedBufferCountAndHandlesCountersThatReset() {
        val previous = VideoTimings(1000, 550.0, 2, 196_000.0, 100_000)
        val current = VideoTimings(1030, 550.2, 3, 196_003.0, 100_060)
        assertEquals(50.0, recentBufferMillis(previous, current)!!, 0.001)
        assertNull(recentBufferMillis(null, current))
        assertNull(recentBufferMillis(previous, current.copy(jitterBufferEmitted = 100_000)))
        assertNull(recentBufferMillis(previous, current.copy(jitterBufferSeconds = 2.0)))
        assertNull(recentBufferMillis(previous, current.copy(jitterBufferSeconds = null)))
    }

    @Test
    fun displaysOnlyRecognizedCodecTypes() {
        assertEquals("H.264", videoCodecName("video/H264"))
        assertEquals("AV1", videoCodecName("video/av1"))
        assertNull(videoCodecName("video/rtx"))
        assertNull(videoCodecName(null))
    }

    @Test
    fun computesTargetAndMinimumBufferFromTheirOwnCounters() {
        val previous = VideoTimings(100, null, null, jitterBufferEmitted = 90,
            jitterBufferTargetSeconds = 3.0, jitterBufferMinimumSeconds = 1.0)
        val current = previous.copy(framesDecoded = 105, jitterBufferEmitted = 100,
            jitterBufferTargetSeconds = 3.3, jitterBufferMinimumSeconds = 1.15)
        assertEquals(30.0, recentTargetBufferMillis(previous, current)!!, 0.001)
        assertEquals(15.0, recentMinimumBufferMillis(previous, current)!!, 0.001)
        assertNull(recentTargetBufferMillis(previous, current.copy(jitterBufferTargetSeconds = null)))
        assertNull(recentMinimumBufferMillis(previous, current.copy(jitterBufferMinimumSeconds = 0.5)))
        assertNull(recentMinimumBufferMillis(previous, current.copy(jitterBufferEmitted = 90)))
    }

    @Test
    fun labelsDecoderEfficiencyOnlyWhenReported() {
        assertEquals("解码器 MediaCodec 省电", videoDecoderSummary("MediaCodec", true))
        assertEquals("解码器 FFmpeg", videoDecoderSummary("\u0000FFmpeg\n", null))
        assertEquals("解码器 非省电", videoDecoderSummary(null, false))
        assertNull(videoDecoderSummary(" ", null))
    }

    @Test
    fun comparesWindowedReceiveAndDecodeCadenceIncludingStalls() {
        val before = VideoTimings(110, null, null, timestampUs = 2_000_000.0,
            framesReceived = 120, packetsLost = 3, freezeCount = 1)
        val after = before.copy(framesDecoded = 161, timestampUs = 3_500_000.0,
            framesReceived = 210, packetsLost = 3, freezeCount = 2)
        assertEquals("收帧 60 fps · 解码 34 fps · 丢包 0 · 停顿 1 次", videoDeliverySummary(before, after))
        assertEquals("收帧 60 fps · 解码 34 fps · 丢包 0 · 重传收包 3 · 停顿 1 次 · 多包帧组装 12 ms",
            videoDeliverySummary(before.copy(retransmittedPackets = 5, assemblySeconds = 1.2,
                framesAssembledFromMultiplePackets = 100), after.copy(retransmittedPackets = 8,
                assemblySeconds = 1.32, framesAssembledFromMultiplePackets = 110)))
        assertEquals(0, windowFrameRate(110, 110, before.timestampUs, after.timestampUs))
        assertNull(windowFrameRate(110, 109, before.timestampUs, after.timestampUs))
        assertNull(windowFrameRate(110, 111, before.timestampUs, before.timestampUs))
    }

    @Test
    fun hostSummaryAcceptsOnlyBoundedNumbersAndKnownLimitations() {
        assertEquals("采集 60 fps · 编码 0 fps · 发送 21 fps · 编码耗时 6 ms · 发包平均排队 4 ms · 受限 带宽",
            hostVideoSummary(60, 0, 21, 6, 4, "bandwidth"))
        assertEquals("发送 21 fps", hostVideoSummary(null, null, 21, null, null, null))
        assertNull(hostVideoSummary(-1, 241, null, 1001, -1, "custom"))
    }
}
