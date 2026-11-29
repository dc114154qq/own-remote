package app.ownremote.client

import org.json.JSONObject

internal data class RemoteApp(val id: String, val label: String)
internal enum class RemoteAppOutcome { STARTED, REJECTED, TIMED_OUT }

internal const val maxRemoteAppMessage = 8_192
internal const val remoteAppTimeoutMillis = 15_000L

internal class RemoteApps {
    private data class Launch(val app: RemoteApp, val request: String, val deadline: Long)

    var catalog: List<RemoteApp>? = null
        private set
    private var pending: Launch? = null

    fun catalogRequest(): JSONObject = JSONObject().put("type", "remote-apps-request").put("version", 1)

    fun receiveCatalog(message: JSONObject, size: Int): Boolean {
        if (size !in 1..maxRemoteAppMessage || message.length() != 3 ||
            message.opt("type") != "remote-apps" || message.opt("version") != 1
        ) return false
        val items = message.optJSONArray("apps") ?: return false
        if (items.length() > 16) return false
        val ids = HashSet<String>()
        val next = ArrayList<RemoteApp>(items.length())
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: return false
            val id = item.opt("id") as? String ?: return false
            val label = item.opt("label") as? String ?: return false
            if (item.length() != 2 || !validId(id) || !ids.add(id) || !validLabel(label)) return false
            next.add(RemoteApp(id, label))
        }
        val changed = catalog != next
        catalog = next
        return changed
    }

    fun start(app: RemoteApp, now: Long, send: (JSONObject) -> Boolean): Boolean {
        if (pending != null || catalog?.contains(app) != true) return false
        val request = randomId(16)
        val message = JSONObject().put("type", "remote-app-launch").put("app", app.id).put("request", request)
        if (!send(message)) return false
        pending = Launch(app, request, now + remoteAppTimeoutMillis)
        return true
    }

    fun receiveResult(message: JSONObject, size: Int, now: Long): RemoteAppOutcome? {
        val launch = pending ?: return null
        if (size !in 1..maxRemoteAppMessage || message.length() != 4 || message.opt("type") != "remote-app-result" ||
            message.opt("app") != launch.app.id || message.opt("request") != launch.request
        ) return null
        val ok = message.opt("ok") as? Boolean ?: return null
        pending = null
        return when {
            now >= launch.deadline -> RemoteAppOutcome.TIMED_OUT
            ok -> RemoteAppOutcome.STARTED
            else -> RemoteAppOutcome.REJECTED
        }
    }

    fun timeout(): Boolean {
        if (pending == null) return false
        pending = null
        return true
    }

    fun reset(): Boolean {
        pending = null
        val changed = catalog != null
        catalog = null
        return changed
    }

    private fun validId(id: String): Boolean =
        id.length == 22 && runCatching { fromBase64(id, 16).size == 16 }.getOrDefault(false)

    private fun validLabel(label: String): Boolean = label.length in 1..64 && label.isNotBlank() &&
        label.codePoints().noneMatch {
            when (Character.getType(it)) {
                Character.CONTROL.toInt(), Character.FORMAT.toInt(), Character.SURROGATE.toInt() -> true
                else -> false
            }
        }
}
