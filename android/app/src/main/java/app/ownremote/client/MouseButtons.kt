package app.ownremote.client

internal class MouseButtons {
    private val owners = arrayOfNulls<Int>(3)

    fun update(button: Int, down: Boolean, deviceId: Int): Boolean {
        val owner = owners[button]
        if (down) {
            if (owner != null) return false
            owners[button] = deviceId
        } else {
            if (owner != deviceId) return false
            owners[button] = null
        }
        return true
    }

    fun isHeld(): Boolean = owners.any { it != null }

    fun isHeldBy(deviceId: Int): Boolean = deviceId in owners

    fun reset() = owners.fill(null)
}
