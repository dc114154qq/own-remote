package app.ownremote.client

internal class MiniWindow {
    data class Entry(val session: String, val token: String)

    var entry: Entry? = null
        private set

    fun begin(session: String): Entry? {
        if (entry != null) return null
        return Entry(session, randomId(16)).also { entry = it }
    }

    fun accepts(session: String?, token: String?, pinned: Boolean): Boolean {
        val current = entry ?: return false
        return pinned && current.session == session && current.token == token
    }

    fun clear(): Entry? = entry.also { entry = null }
}

internal fun miniWindowAspect(width: Int, height: Int): Pair<Int, Int> {
    if (width <= 0 || height <= 0) return 16 to 9
    // Android's ordinary PiP window accepts ratios from 1:2.39 to 2.39:1.
    if (width.toLong() * 100 > height.toLong() * 239) return 239 to 100
    if (height.toLong() * 100 > width.toLong() * 239) return 100 to 239
    return width to height
}
