package app.ownremote.client

import org.webrtc.RTCStats

internal data class IceStage(
    val descriptionApplied: Boolean,
    val localCandidate: Boolean?,
    val remoteCandidate: Boolean?,
    val selectedUdp: Boolean?,
    val dtls: String?,
    val channel: String?,
    val fileOnly: Boolean,
    val remoteAdded: Int,
    val remoteRejected: Int,
) {
    fun describe(): String {
        val phase = when {
            !descriptionApplied -> "协商未确认"
            localCandidate == false || remoteCandidate == false -> "候选收集"
            selectedUdp == false && localCandidate == true && remoteCandidate == true -> "UDP 直连检查"
            selectedUdp == true && dtls in incompleteDtlsStates -> "DTLS 握手"
            selectedUdp == true && dtls == "connected" && channel == "open" -> "已建立"
            selectedUdp == true && dtls == "connected" && channel in incompleteChannelStates -> "数据通道"
            else -> "阶段待确认"
        }
        val negotiated = if (descriptionApplied) "已确认" else "未确认"
        val dtlsLabel = when (dtls) {
            "new" -> "未开始"
            "connecting" -> "握手中"
            "connected" -> "已连接"
            "closed" -> "已关闭"
            "failed" -> "失败"
            else -> "未知"
        }
        val channelLabel = when (channel) {
            "connecting" -> "连接中"
            "open" -> "已打开"
            "closing" -> "关闭中"
            "closed" -> "已关闭"
            else -> "未知"
        }
        val channelName = if (fileOnly) "文件通道" else "控制通道"
        val added = if (remoteAdded + remoteRejected == 0) "未知" else "成功 $remoteAdded · 拒绝 $remoteRejected"
        return "ICE 阶段 · $phase\n协商 $negotiated · 本机候选 ${evidence(localCandidate)} · " +
            "对端候选 ${evidence(remoteCandidate)} · 已选 UDP ${evidence(selectedUdp)} · " +
            "DTLS $dtlsLabel · $channelName $channelLabel\n对端增量候选加入 · $added"
    }

    private fun evidence(value: Boolean?): String = when (value) {
        true -> "有"
        false -> "无"
        null -> "未知"
    }
}

private val incompleteDtlsStates = setOf("new", "connecting", "closed", "failed")
private val incompleteChannelStates = setOf("connecting", "closing", "closed")
private val incompleteIcePairStates = setOf("frozen", "waiting", "in-progress", "failed")

internal data class IceStageTransport(val selectedUdp: Boolean? = null, val dtls: String? = null)

internal fun iceStageTransport(stats: Map<String, RTCStats>, previousPairId: String?): IceStageTransport {
    val transports = stats.values.filter { it.type == "transport" }
    val sctpTransportIds = stats.values.filter { it.type == "sctp-transport" }
        .mapNotNull { it.members["transportId"] as? String }.distinct()
    val transport = when (sctpTransportIds.size) {
        0 -> transports.filter { it.members["selectedCandidatePairId"] is String }.singleOrNull()
        1 -> transports.singleOrNull { it.id == sctpTransportIds.single() }
        else -> null
    } ?: return IceStageTransport()
    val pairId = transport.members["selectedCandidatePairId"] as? String ?: return IceStageTransport()
    val pair = stats[pairId]?.takeIf { pairId != previousPairId && it.type == "candidate-pair" }
        ?: return IceStageTransport()
    val pairState = pair.members["state"] as? String
    if (pairState in incompleteIcePairStates) return IceStageTransport(selectedUdp = false)
    if (pairState != "succeeded") return IceStageTransport()
    fun candidate(key: String, type: String): CandidateRoute? {
        val value = stats[pair.members[key] as? String]?.takeIf { it.type == type }?.members ?: return null
        return CandidateRoute(value["candidateType"] as? String, value["protocol"] as? String, value["relayProtocol"] as? String)
    }
    val selectedUdp = when (verifyDirectPath(listOf(candidate("localCandidateId", "local-candidate") to
            candidate("remoteCandidateId", "remote-candidate")))) {
        DirectPathVerification.VERIFIED -> true
        DirectPathVerification.REJECTED -> false
        DirectPathVerification.PENDING -> null
    }
    val dtls = (transport.members["dtlsState"] as? String)?.takeIf { it == "connected" || it in incompleteDtlsStates }
    return IceStageTransport(selectedUdp, dtls)
}

internal fun hasDirectUdpCandidateStats(stats: RTCStats): Boolean = when (stats.type) {
    "local-candidate", "remote-candidate" -> stats.members["protocol"] == "udp" &&
        stats.members["candidateType"] in directIceCandidateTypes && stats.members["relayProtocol"] == null
    else -> false
}
