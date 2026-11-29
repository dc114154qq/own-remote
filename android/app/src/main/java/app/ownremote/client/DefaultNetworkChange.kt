package app.ownremote.client

internal class DefaultNetworkChange {
    private var stable: Long? = null
    private var pending: Long? = null

    // Return true only when a newly observed handle needs a fresh stabilization timer.
    fun observe(handle: Long?): Boolean {
        if (handle == pending) return false
        pending = handle?.takeUnless { it == stable }
        return pending != null
    }

    val hasPending: Boolean get() = pending != null

    fun finish(): Long? {
        val handle = pending ?: return null
        val changed = stable != null
        stable = handle
        pending = null
        return handle.takeIf { changed }
    }

    fun reset() {
        stable = null
        pending = null
    }
}
