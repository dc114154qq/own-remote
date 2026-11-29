package app.ownremote.client

import java.util.Locale

internal data class AnswerBinding(
    val fingerprints: Set<String>,
    val permissions: Set<String>,
    val separateAudio: Boolean = false,
    val cursorOverlay: Boolean = false,
    val maxCustomBitrateKbps: Int? = null,
    val qualityPresets: Boolean = false,
) {
    companion object {
        private val sha256Fingerprint = Regex("a=fingerprint:sha-256 ((?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2})")
        private val dataMedia = Regex("m=application ([1-9][0-9]{0,4}) UDP/DTLS/SCTP webrtc-datachannel")

        fun hasFileOnlyMedia(sdp: String): Boolean {
            val media = sdp.lineSequence().filter { it.trimStart().startsWith("m=", ignoreCase = true) }
            val line = media.singleOrNull() ?: return false
            val port = dataMedia.matchEntire(line)?.groupValues?.get(1)?.toInt() ?: return false
            return port <= 65535
        }

        fun fingerprints(sdp: String): Set<String> {
            require(sdp.length in 1..42_000)
            return sdp.lineSequence().filter { it.startsWith("a=fingerprint:") }.map { line ->
                val fingerprint = requireNotNull(sha256Fingerprint.matchEntire(line.trimEnd()))
                fingerprint.groupValues[1].uppercase(Locale.ROOT)
            }.toSet().also { require(it.isNotEmpty()) }
        }
    }
}

internal fun confirmedSeparateAudio(requested: Boolean, flag: Any?, sdp: String): Boolean {
    require(flag == null || flag is Boolean)
    if (flag != true) return false
    require(requested)
    val audio = sendingStreamId(sdp, "audio")
    val video = sendingStreamId(sdp, "video")
    require(audio != null && video != null && audio != video)
    return true
}

private fun sendingStreamId(sdp: String, kind: String): String? {
    val sections = sdp.split(Regex("\\r?\\n(?=m=)"))
    val lines = sections.singleOrNull { it.startsWith("m=$kind ") }?.lineSequence()?.toList() ?: return null
    val port = lines.first().split(' ').getOrNull(1)?.toIntOrNull() ?: return null
    if (port !in 1..65535 || lines.any { it == "a=recvonly" || it == "a=inactive" }) return null
    return lines.mapNotNull { streamIdLine.matchEntire(it)?.groupValues?.get(1) }
        .distinct().singleOrNull()?.takeUnless { it == "-" }
}

private val streamIdLine = Regex("a=msid:(\\S+)\\s+\\S+")

// The caller verifies the SDP envelope against the expected peer's public key before checking proof.
internal fun validInitialProof(peerWasPinned: Boolean, expected: String?, proof: String?): Boolean =
    if (proof == null) peerWasPinned else expected != null && proofsMatch(expected, proof)

internal fun validRecoveryAnswer(
    oldSession: String?,
    echoedSession: Any?,
    remembered: Boolean?,
    reconnectSupported: Boolean,
    granted: Set<String>,
    requested: List<String>,
): Boolean = if (oldSession == null) echoedSession == null else
    echoedSession == oldSession && remembered == true && reconnectSupported && granted == requested.toSet()
