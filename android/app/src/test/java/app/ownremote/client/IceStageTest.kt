package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.webrtc.RTCStats

class IceStageTest {
    private val unobserved = IceStage(false, null, null, null, null, null, false, 0, 0)

    @Test
    fun classifiesOnlyExplicitNegotiationAndTransportEvidence() {
        assertPhase("协商未确认", unobserved)
        val answered = unobserved.copy(descriptionApplied = true)
        assertPhase("阶段待确认", answered)
        assertPhase("候选收集", answered.copy(localCandidate = false))
        val candidates = answered.copy(localCandidate = true, remoteCandidate = true)
        assertPhase("阶段待确认", candidates)
        assertPhase("UDP 直连检查", candidates.copy(selectedUdp = false))
        val direct = candidates.copy(selectedUdp = true)
        assertPhase("阶段待确认", direct)
        assertPhase("DTLS 握手", direct.copy(dtls = "connecting", channel = "open"))
        assertPhase("阶段待确认", direct.copy(dtls = "connected"))
        assertPhase("数据通道", direct.copy(dtls = "connected", channel = "connecting"))
        assertPhase("已建立", direct.copy(dtls = "connected", channel = "open"))
    }

    @Test
    fun redactsUntrustedStateValuesAndReportsTrickleResultsSeparately() {
        val stage = unobserved.copy(descriptionApplied = true, selectedUdp = true, dtls = "2001:db8::15",
            channel = "192.0.2.15", fileOnly = true, remoteAdded = 2, remoteRejected = 1)
        val text = stage.describe()
        assertTrue(text.contains("已选 UDP 有 · DTLS 未知 · 文件通道 未知"))
        assertTrue(text.contains("对端增量候选加入 · 成功 2 · 拒绝 1"))
        assertFalse(text.contains("2001:db8::15"))
        assertFalse(text.contains("192.0.2.15"))
        assertTrue(unobserved.describe().contains("对端增量候选加入 · 未知"))
    }

    @Test
    fun onlyUsesTheTransportSelectedPairAndDtlsFromThatExactTransport() {
        val stats = directStats()
        assertEquals(IceStageTransport(true, "connecting"), iceStageTransport(stats, null))
        assertEquals(IceStageTransport(), iceStageTransport(stats - "transport", null))
        assertEquals(IceStageTransport(), iceStageTransport(stats, "pair"))
        val other = stats + ("other" to record("transport", "other", "dtlsState" to "connected"))
        assertEquals(IceStageTransport(true, "connecting"), iceStageTransport(other, null))
    }

    @Test
    fun usesExplicitSctpTransportLinkWhenMultiplePairsAppear() {
        val stats = directStats() + ("other" to record("transport", "other", "selectedCandidatePairId" to "pair",
            "dtlsState" to "connected"))
        assertEquals(IceStageTransport(), iceStageTransport(stats, null))
        val linked = stats + ("sctp" to record("sctp-transport", "sctp", "transportId" to "transport"))
        assertEquals(IceStageTransport(true, "connecting"), iceStageTransport(linked, null))
    }

    @Test
    fun routeVerificationDistinguishesUncheckedNonUdpAndMissingStats() {
        val stats = directStats()
        assertEquals(IceStageTransport(null, "connecting"), iceStageTransport(stats - "remote", null))
        val relayed = stats + ("remote" to record("remote-candidate", "remote", "candidateType" to "relay", "protocol" to "udp"))
        assertEquals(IceStageTransport(false, "connecting"), iceStageTransport(relayed, null))
        val pending = stats + ("pair" to record("candidate-pair", "pair", "state" to "in-progress"))
        assertEquals(IceStageTransport(false), iceStageTransport(pending, null))
    }

    private fun assertPhase(phase: String, stage: IceStage) = assertEquals("ICE 阶段 · $phase", stage.describe().lineSequence().first())

    private fun directStats() = listOf(
        record("transport", "transport", "selectedCandidatePairId" to "pair", "dtlsState" to "connecting"),
        record("candidate-pair", "pair", "state" to "succeeded", "nominated" to true,
            "localCandidateId" to "local", "remoteCandidateId" to "remote"),
        record("local-candidate", "local", "candidateType" to "host", "protocol" to "udp"),
        record("remote-candidate", "remote", "candidateType" to "srflx", "protocol" to "udp"),
    ).associateBy { it.id }

    private fun record(type: String, id: String, vararg members: Pair<String, Any>): RTCStats = RTCStats(0L, type, id, mapOf(*members))
}
