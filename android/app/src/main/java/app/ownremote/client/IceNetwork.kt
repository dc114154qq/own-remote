package app.ownremote.client

import okhttp3.HttpUrl.Companion.toHttpUrl
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.UnknownHostException

internal fun stunUrls(origin: String): List<String> {
    if (origin.isBlank()) return emptyList()
    val host = parseOrigin(origin).toHttpUrl().host
    val address = if (':' in host) "[$host]" else host
    return listOf("stun:$address:3478")
}

internal fun isUnusableIceCandidate(candidateSdp: String): Boolean {
    val fields = candidateSdp.trim().split(Regex("\\s+"))
    if (fields.size < 8 || !fields[0].startsWith("candidate:") || fields[6] != "typ") return false
    // The related address is the local base socket, not the endpoint the peer dials.
    return isUnusableCandidateAddress(fields[4])
}

private fun isUnusableCandidateAddress(address: String): Boolean {
    val host = address.substringBefore('%')
    if (':' in host) {
        if (!numericIpv6.matches(host)) return true
        // A colon and the character whitelist guarantee this is parsed locally as a literal.
        val literal = try { InetAddress.getByName(host) } catch (_: UnknownHostException) { return true }
        return when (literal) {
            is Inet4Address -> unusableV4(literal.address[0].toInt() and 255, literal.address[1].toInt() and 255)
            is Inet6Address -> literal.isAnyLocalAddress || literal.isLoopbackAddress || literal.isLinkLocalAddress
            else -> true
        }
    }
    if (!dottedNumeric.matches(host)) return false
    val parts = host.split('.').map { it.toIntOrNull() }
    return parts.size != 4 || parts.any { it == null || it !in 0..255 } ||
        unusableV4(parts[0]!!, parts[1]!!)
}

private val numericIpv6 = Regex("[0-9a-fA-F:.]+")
private val dottedNumeric = Regex("[0-9.]+")

private fun unusableV4(first: Int, second: Int): Boolean =
    first == 0 || first == 127 || first == 169 && second == 254 || first == 198 && second in 18..19
