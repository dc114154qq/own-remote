package app.ownremote.client

import java.net.Inet6Address
import java.net.InetAddress
import java.net.UnknownHostException

internal enum class CandidateAddress { PRIVATE, MDNS, PUBLIC, UNKNOWN }

internal data class CandidateRoute(
    val type: String?,
    val protocol: String?,
    val relayProtocol: String?,
    val address: CandidateAddress = CandidateAddress.UNKNOWN,
)

internal enum class IceAddressFamily { IPV4, IPV6, UNKNOWN }

internal data class IceProbeSample(val pair: String, val responses: Long?, val totalSeconds: Double?)

internal data class IceProbeWindow(val averageMillis: Int, val responses: Long)

internal fun iceProbeWindow(previous: IceProbeSample?, current: IceProbeSample): IceProbeWindow? {
    if (previous?.pair != current.pair) return null
    val oldResponses = previous.responses ?: return null
    val newResponses = current.responses ?: return null
    val oldSeconds = previous.totalSeconds ?: return null
    val newSeconds = current.totalSeconds ?: return null
    if (oldResponses < 0 || newResponses <= oldResponses || !oldSeconds.isFinite() ||
        !newSeconds.isFinite() || oldSeconds < 0 || newSeconds < oldSeconds) return null
    val count = newResponses - oldResponses
    val averageMillis = (newSeconds - oldSeconds) * 1000 / count
    if (averageMillis !in 0.0..86_400_000.0) return null
    return IceProbeWindow(kotlin.math.round(averageMillis).toInt(), count)
}

internal fun iceCheckSummary(label: String, pairs: List<Map<String, Any>>): String {
    fun observed(field: String): String {
        val counters = pairs.mapNotNull { (it[field] as? Number)?.toDouble()?.takeIf { count -> count.isFinite() && count >= 0 } }
        val positive = counters.count { it > 0 }
        return when {
            counters.size == pairs.size -> "$positive 对"
            positive > 0 -> "至少 $positive 对"
            else -> "未知"
        }
    }
    return "$label 检查 ${observed("requestsSent")}，有应答 ${observed("responsesReceived")}，" +
        "收到请求 ${observed("requestsReceived")}，已回包 ${observed("responsesSent")}"
}

internal fun publicIpv6CheckSummary(pairs: List<Map<String, Any>>): String = iceCheckSummary("IPv6", pairs)

internal fun iceAddressFamily(value: String?): IceAddressFamily {
    val host = value?.substringBefore('%') ?: return IceAddressFamily.UNKNOWN
    if (':' in host && numericIpv6.matches(host)) {
        return when (runCatching { InetAddress.getByName(host) }.getOrNull()) {
            is Inet6Address -> IceAddressFamily.IPV6
            null -> IceAddressFamily.UNKNOWN
            else -> IceAddressFamily.IPV4
        }
    }
    val parts = host.split('.')
    return if (parts.size == 4 && parts.all { ipv4Octet.matches(it) && it.toInt() in 0..255 }) {
        IceAddressFamily.IPV4
    } else IceAddressFamily.UNKNOWN
}

internal fun describeRoute(local: CandidateRoute?, remote: CandidateRoute?): String {
    val relay = listOfNotNull(local, remote).filter { it.type == "relay" }
    if (relay.isNotEmpty()) {
        val transports = relay.mapNotNull { protocolName(it.relayProtocol) }.distinct()
        return if (transports.isEmpty()) "中继" else "中继 ${transports.joinToString("/")}"
    }
    val direct = setOf("host", "srflx", "prflx")
    if (local == null || remote == null || local.type !in direct || remote.type !in direct) return "已连接"
    val localAddresses = setOf(CandidateAddress.PRIVATE, CandidateAddress.MDNS)
    val localHostPair = local.type == "host" && remote.type == "host" &&
        local.address in localAddresses && remote.address in localAddresses
    val privatePeerReflexive = local.address == CandidateAddress.PRIVATE && remote.address == CandidateAddress.PRIVATE &&
        setOf(local.type, remote.type) == setOf("host", "prflx")
    val path = when {
        localHostPair || privatePeerReflexive -> "局域网直连"
        local.type == "srflx" && remote.type == "srflx" -> "公网直连"
        local.address == CandidateAddress.PUBLIC && remote.address == CandidateAddress.PUBLIC -> "公网直连"
        else -> "P2P 直连"
    }
    return (protocolName(local.protocol) ?: protocolName(remote.protocol))?.let { "$path $it" } ?: path
}

internal fun classifyCandidateAddress(value: String?): CandidateAddress {
    if (value == null) return CandidateAddress.UNKNOWN
    if (mdnsAddress.matches(value)) return CandidateAddress.MDNS
    val host = value.substringBefore('%')
    if (':' in host) {
        if (!numericIpv6.matches(host)) return CandidateAddress.UNKNOWN
        // Only an IPv6 literal reaches the parser. It never performs a network lookup.
        val address = try { InetAddress.getByName(host) } catch (_: UnknownHostException) {
            return CandidateAddress.UNKNOWN
        }
        val bytes = address.address.map { it.toInt() and 0xff }
        if (address !is Inet6Address) return classifyIpv4(bytes)
        val first = bytes[0] * 256 + bytes[1]
        return when {
            first in 0xfc00..0xfdff || first in 0xfe80..0xfebf -> CandidateAddress.PRIVATE
            first == 0x2001 && (bytes[2] <= 1 || bytes[2] == 0x0d && bytes[3] == 0xb8) -> CandidateAddress.UNKNOWN
            first == 0x3fff && bytes[2] < 16 -> CandidateAddress.UNKNOWN
            first in 0x2000..0x3fff -> CandidateAddress.PUBLIC
            else -> CandidateAddress.UNKNOWN
        }
    }
    val parts = value.split('.')
    if (parts.size != 4 || parts.any { !ipv4Octet.matches(it) }) return CandidateAddress.UNKNOWN
    return classifyIpv4(parts.map(String::toInt))
}

private val mdnsAddress = Regex("[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.local\\.?", RegexOption.IGNORE_CASE)
private val numericIpv6 = Regex("[0-9a-fA-F:.]+")
private val ipv4Octet = Regex("[0-9]{1,3}")

private fun classifyIpv4(parts: List<Int>): CandidateAddress {
    val (first, second, third) = parts
    return when {
        parts.any { it !in 0..255 } -> CandidateAddress.UNKNOWN
        first == 10 || first == 172 && second in 16..31 ||
            first == 192 && second == 168 || first == 169 && second == 254 -> CandidateAddress.PRIVATE
        first in 1..223 && first != 127 && !(first == 100 && second in 64..127) &&
            !(first == 192 && second == 0 && third in setOf(0, 2)) &&
            !(first == 192 && second == 88 && third == 99) &&
            !(first == 198 && (second in 18..19 || second == 51 && third == 100)) &&
            !(first == 203 && second == 0 && third == 113) -> CandidateAddress.PUBLIC
        else -> CandidateAddress.UNKNOWN
    }
}

private fun protocolName(value: String?): String? = when (value?.lowercase()) {
    "udp" -> "UDP"
    "tcp" -> "TCP"
    "tls" -> "TLS"
    else -> null
}

internal data class VideoTimings(
    val framesDecoded: Long,
    val totalDecodeSeconds: Double?,
    val framesDropped: Long?,
    val jitterBufferSeconds: Double? = null,
    val jitterBufferEmitted: Long? = null,
    val jitterBufferTargetSeconds: Double? = null,
    val jitterBufferMinimumSeconds: Double? = null,
    val timestampUs: Double? = null,
    val framesReceived: Long? = null,
    val packetsLost: Long? = null,
    val freezeCount: Long? = null,
    val retransmittedPackets: Long? = null,
    val assemblySeconds: Double? = null,
    val framesAssembledFromMultiplePackets: Long? = null,
)

internal fun windowFrameRate(previous: Long?, current: Long?, beforeUs: Double?, nowUs: Double?): Int? {
    if (previous == null || current == null || beforeUs == null || nowUs == null ||
        previous < 0 || current < previous) return null
    val durationUs = nowUs - beforeUs
    if (!durationUs.isFinite() || durationUs !in 300_000.0..10_000_000.0) return null
    val fps = (current - previous) * 1_000_000.0 / durationUs
    return fps.takeIf { it in 0.0..240.0 }?.let { kotlin.math.round(it).toInt() }
}

internal fun videoDeliverySummary(previous: VideoTimings?, current: VideoTimings): String? {
    previous ?: return null
    fun rate(before: Long?, after: Long?) = windowFrameRate(before, after, previous.timestampUs, current.timestampUs)
    fun delta(before: Long?, after: Long?) =
        if (before != null && after != null && before >= 0 && after >= before) after - before else null
    val parts = listOfNotNull(
        rate(previous.framesReceived, current.framesReceived)?.let { "收帧 $it fps" },
        rate(previous.framesDecoded, current.framesDecoded)?.let { "解码 $it fps" },
        delta(previous.packetsLost, current.packetsLost)?.let { "丢包 $it" },
        delta(previous.retransmittedPackets, current.retransmittedPackets)?.let { "重传收包 $it" },
        delta(previous.freezeCount, current.freezeCount)?.let { "停顿 $it 次" },
        recentAverageMillis(previous.assemblySeconds, current.assemblySeconds,
            previous.framesAssembledFromMultiplePackets, current.framesAssembledFromMultiplePackets)
            ?.takeIf { it in 0.0..10_000.0 }?.let { "多包帧组装 ${kotlin.math.round(it).toInt()} ms" },
    )
    return parts.takeIf { it.isNotEmpty() }?.joinToString(" · ")
}

internal fun hostVideoSummary(
    captureFps: Int?, encodeFps: Int?, sendFps: Int?, encodeMs: Int?, sendQueueMs: Int?, limitation: String?,
): String? {
    val limit = when (limitation) {
        "none" -> "无"
        "cpu" -> "CPU"
        "bandwidth" -> "带宽"
        "other" -> "其他"
        else -> null
    }
    val parts = listOfNotNull(
        captureFps?.takeIf { it in 0..240 }?.let { "采集 $it fps" },
        encodeFps?.takeIf { it in 0..240 }?.let { "编码 $it fps" },
        sendFps?.takeIf { it in 0..240 }?.let { "发送 $it fps" },
        encodeMs?.takeIf { it in 0..1000 }?.let { "编码耗时 $it ms" },
        sendQueueMs?.takeIf { it in 0..1000 }?.let { "发包平均排队 $it ms" },
        limit?.let { "受限 $it" },
    )
    return parts.takeIf { it.isNotEmpty() }?.joinToString(" · ")
}

internal fun recentDecodeMillis(previous: VideoTimings?, current: VideoTimings): Double? =
    recentAverageMillis(previous?.totalDecodeSeconds, current.totalDecodeSeconds, previous?.framesDecoded, current.framesDecoded)

internal fun recentBufferMillis(previous: VideoTimings?, current: VideoTimings): Double? =
    recentAverageMillis(previous?.jitterBufferSeconds, current.jitterBufferSeconds, previous?.jitterBufferEmitted, current.jitterBufferEmitted)

internal fun recentTargetBufferMillis(previous: VideoTimings?, current: VideoTimings): Double? =
    recentAverageMillis(previous?.jitterBufferTargetSeconds, current.jitterBufferTargetSeconds,
        previous?.jitterBufferEmitted, current.jitterBufferEmitted)

internal fun recentMinimumBufferMillis(previous: VideoTimings?, current: VideoTimings): Double? =
    recentAverageMillis(previous?.jitterBufferMinimumSeconds, current.jitterBufferMinimumSeconds,
        previous?.jitterBufferEmitted, current.jitterBufferEmitted)

private fun recentAverageMillis(oldSeconds: Double?, seconds: Double?, oldCount: Long?, count: Long?): Double? {
    if (oldSeconds == null || seconds == null || oldCount == null || count == null) return null
    val secondsDelta = seconds - oldSeconds
    val countDelta = count - oldCount
    return if (countDelta > 0 && secondsDelta >= 0 && secondsDelta.isFinite()) secondsDelta * 1_000 / countDelta else null
}

internal fun recentDroppedFrames(previous: VideoTimings?, current: VideoTimings): Long? {
    val oldDrops = previous?.framesDropped ?: return null
    val drops = current.framesDropped ?: return null
    return (drops - oldDrops).takeIf { it >= 0 }
}

internal fun videoCodecName(mime: String?): String? = when (mime?.lowercase()) {
    "video/h264" -> "H.264"
    "video/h265" -> "H.265"
    "video/vp8" -> "VP8"
    "video/vp9" -> "VP9"
    "video/av1" -> "AV1"
    else -> null
}

internal fun videoDecoderSummary(implementation: String?, powerEfficient: Boolean?): String? {
    val name = implementation?.filterNot(Char::isISOControl)?.trim()?.take(32)?.takeIf(String::isNotEmpty)
    val efficiency = when (powerEfficient) {
        true -> "省电"
        false -> "非省电"
        null -> null
    }
    val details = listOfNotNull(name, efficiency).joinToString(" ")
    return details.takeIf(String::isNotEmpty)?.let { "解码器 $it" }
}
