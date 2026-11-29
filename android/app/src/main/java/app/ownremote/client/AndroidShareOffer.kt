package app.ownremote.client

import org.json.JSONObject

internal data class AndroidShareOffer(
    val peer: String,
    val id: String,
    val sdp: String,
    val wantsPlaybackAudio: Boolean,
    val proof: String?,
)

internal fun decodeAndroidShareSignal(local: String, peer: String, envelope: JSONObject): Pair<String, JSONObject>? = runCatching {
    val kind = envelope.opt("kind") as? String ?: return null
    if (kind !in setOf("offer", "candidate", "close")) return null
    val id = envelope.opt("session") as? String ?: return null
    if (fromBase64(id, 16).size != 16) return null
    val encoded = envelope.opt("body") as? String ?: return null
    val signature = envelope.opt("signature") as? String ?: return null
    if (!DeviceIdentity.verify(peer, signalText(peer, local, kind, id, encoded), signature)) return null
    kind to JSONObject(fromBase64(encoded, 65_536).toString(Charsets.UTF_8))
}.getOrNull()

internal fun readAndroidShareOffer(peer: String, id: String, body: JSONObject, now: Long): AndroidShareOffer? = runCatching {
    val issued = folderWireInteger(body.opt("issuedAt")) ?: return null
    if (issued !in (now - 60_000)..(now + 60_000) || body.opt("directOnly") != true ||
        body.opt("restart") == true || body.has("recoverFrom") || body.opt("turn") == true) return null
    val scopes = body.optJSONArray("permissions") ?: return null
    if (scopes.length() !in 1..4) return null
    val permissions = (0 until scopes.length()).map { scopes.opt(it) as? String ?: return null }.toSet()
    if ("view" !in permissions || permissions.size != scopes.length() ||
        !SessionPermissions.fromScopes(permissions).scopes().toSet().containsAll(permissions)) return null
    val sdp = body.opt("sdp") as? String ?: return null
    AnswerBinding.fingerprints(sdp)
    if (!validAndroidShareMedia(sdp)) return null
    val proof = if (body.has("proof")) {
        val value = body.opt("proof") as? String ?: return null
        if (fromBase64(value, 32).size != 32) return null
        value
    } else null
    AndroidShareOffer(peer, id, directUdpSdp(sdp), sdp.lineSequence().any { it.startsWith("m=audio ") }, proof)
}.getOrNull()

private fun validAndroidShareMedia(sdp: String): Boolean {
    val sections = sdp.split(Regex("\r?\n(?=m=)"))
    val active = sections.drop(1).map {
        val line = it.lineSequence().first().split(' ')
        val port = line.getOrNull(1)?.toIntOrNull() ?: return false
        val mid = it.lineSequence().singleOrNull { row -> row.startsWith("a=mid:") }?.substring(6) ?: return false
        Triple(line.first(), port, mid)
    }.filter { it.second in 1..65535 }
    if (active.count { it.first == "m=video" } !in 1..2 || active.count { it.first == "m=application" } != 1 ||
        active.count { it.first == "m=audio" } > 1 || active.any { it.first !in setOf("m=video", "m=audio", "m=application") }) return false
    val bundle = sections.first().lineSequence().singleOrNull { it.startsWith("a=group:BUNDLE ") }
        ?.substringAfter("a=group:BUNDLE ")?.trim()?.split(' ')?.toSet() ?: return false
    return active.map { it.third }.toSet().size == active.size && active.all { it.third in bundle }
}
