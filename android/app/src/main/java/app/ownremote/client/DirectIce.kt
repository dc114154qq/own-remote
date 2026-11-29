package app.ownremote.client

import org.json.JSONArray
import org.webrtc.PeerConnection

private val candidateFields = Regex("\\s+")
private val sdpCandidates = Regex("^[ \\t]*a=candidate:[^\\r\\n]*(?:\\r?\\n|$)",
    setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE))
internal val directIceCandidateTypes = setOf("host", "srflx", "prflx")

internal fun validDirectOnlyAnswer(requested: Boolean, value: Any?): Boolean =
    if (requested) value == true else value == null || value == false

internal fun isDirectUdpCandidate(line: String): Boolean {
    val fields = line.trim().split(candidateFields, limit = 9)
    return fields.size >= 8 && fields[0].startsWith("candidate:", ignoreCase = true) &&
        fields[2].equals("udp", ignoreCase = true) && fields[6].equals("typ", ignoreCase = true) &&
        fields[7].lowercase() in directIceCandidateTypes
}

internal fun isRelayUdpCandidate(line: String): Boolean {
    val fields = line.trim().split(candidateFields, limit = 9)
    return fields.size >= 8 && line.none { it == '\r' || it == '\n' } &&
        fields[0].startsWith("candidate:", ignoreCase = true) && fields[2].equals("udp", ignoreCase = true) &&
        fields[5].toIntOrNull() in 1..65535 && fields[6] == "typ" &&
        fields[7] == "relay" && !isUnusableIceCandidate(line)
}

private val turnUrl = Regex("""(?:turn:(?:[a-z0-9.-]+|\[[a-f0-9:]+\]):3478\?transport=udp|turns:(?:[a-z0-9.-]+|\[[a-f0-9:]+\]):5349\?transport=tcp)""", RegexOption.IGNORE_CASE)
private val turnCredential = Regex("[A-Za-z0-9+/]{27}=")

internal fun readTurnIceServer(servers: JSONArray?): PeerConnection.IceServer? {
    if (servers == null || servers.length() !in 1..4) return null
    for (i in 0 until servers.length()) {
        val server = servers.optJSONObject(i) ?: continue
        val urls = server.optJSONArray("urls") ?: continue
        if (urls.length() !in 1..2) continue
        val list = (0 until urls.length()).map { urls.opt(it) as? String ?: "" }
        if (list.any { it.length >= 320 || !turnUrl.matches(it) }) continue
        val username = server.opt("username") as? String ?: continue
        val credential = server.opt("credential") as? String ?: continue
        if (username.length !in 1..160 || !turnCredential.matches(credential)) continue
        return PeerConnection.IceServer.builder(list).setUsername(username).setPassword(credential).createIceServer()
    }
    return null
}

internal fun directUdpSdp(sdp: String, relay: Boolean = false): String = sdpCandidates.replace(sdp) { match ->
    val line = match.value
    val candidate = line.trimStart().substring(2).trimEnd('\r', '\n')
    if (if (relay) isRelayUdpCandidate(candidate) else isDirectUdpCandidate(candidate) && !isUnusableIceCandidate(candidate)) line else ""
}

internal enum class DirectPathVerification { PENDING, VERIFIED, REJECTED }

internal fun verifyDirectPath(pairs: List<Pair<CandidateRoute?, CandidateRoute?>>, relay: Boolean = false): DirectPathVerification {
    val candidates = pairs.flatMap { listOf(it.first, it.second) }
    if (candidates.any { candidate ->
            candidate != null && (candidate.type?.lowercase()?.let { if (relay) it != "relay" else it !in directIceCandidateTypes } == true ||
                candidate.protocol?.equals("udp", ignoreCase = true) == false ||
                (!relay && candidate.relayProtocol != null))
        }) return DirectPathVerification.REJECTED
    return if (candidates.isNotEmpty() && candidates.all { it?.type != null && it.protocol != null }) {
        DirectPathVerification.VERIFIED
    } else DirectPathVerification.PENDING
}
