package app.ownremote.client

import java.security.MessageDigest
import java.util.UUID

internal class DeviceShortcutTarget private constructor(val origin: String, val peer: String) {
    val id: String
        get() {
            val digest = MessageDigest.getInstance("SHA-256").digest("$origin\n$peer".toByteArray(Charsets.UTF_8))
            return "device-${base64(digest)}"
        }

    companion object {
        fun parse(origin: String?, peer: String?): DeviceShortcutTarget? {
            if (origin == null || peer == null || origin.length > 512 || peer.length != 43) return null
            return runCatching {
                require(fromBase64(peer, 32).size == 32)
                require(parseOrigin(origin) == origin)
                DeviceShortcutTarget(origin, peer)
            }.getOrNull()
        }
    }
}

// The launcher can invoke a private Activity as the shortcut publisher. Only that
// Activity can stage the request; public launcher intents cannot specify the target.
internal class DeviceShortcutHandoff {
    private data class Pending(val token: String, val target: DeviceShortcutTarget, val expiresAt: Long)
    private var pending: Pending? = null

    fun stage(target: DeviceShortcutTarget, now: Long): String {
        val token = UUID.randomUUID().toString()
        pending = Pending(token, target, now + 30_000)
        return token
    }

    fun consume(token: String?, now: Long): DeviceShortcutTarget? {
        val request = pending ?: return null
        if (now >= request.expiresAt) {
            pending = null
            return null
        }
        if (token != request.token) return null
        pending = null
        return request.target
    }
}
