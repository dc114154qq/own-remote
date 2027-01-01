package app.ownremote.client

internal enum class DeviceAvailability(val label: String, val canTap: Boolean) {
    PAIRED("可连接", true),
    CHECKING("确认中", false),
    ONLINE("在线", true),
    OFFLINE("离线", false),
}

// A saved grant can queue one tap. Only a live presence reply can establish online status.
internal fun deviceAvailability(cached: Boolean, online: Boolean, paired: Boolean): DeviceAvailability = when {
    cached && paired -> DeviceAvailability.PAIRED
    cached -> DeviceAvailability.CHECKING
    online -> DeviceAvailability.ONLINE
    else -> DeviceAvailability.OFFLINE
}
