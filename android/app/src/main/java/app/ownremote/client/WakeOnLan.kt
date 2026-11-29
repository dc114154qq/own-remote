package app.ownremote.client

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface

internal object WakeOnLan {
    private val macPattern = Regex("^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$")

    fun normalizeMac(value: String?): String? {
        if (value == null) return null
        val trimmed = value.trim()
        if (!macPattern.matches(trimmed)) return null
        val normalized = trimmed.replace('-', ':').uppercase()
        if (normalized == "00:00:00:00:00:00" || normalized == "FF:FF:FF:FF:FF:FF") return null
        return normalized
    }

    fun buildMagicPacket(mac: String): ByteArray {
        val normalized = requireNotNull(normalizeMac(mac)) { "MAC 地址格式无效" }
        val macBytes = normalized.split(':').map { it.toInt(16).toByte() }.toByteArray()
        val packet = ByteArray(6 + 16 * 6)
        for (i in 0 until 6) packet[i] = 0xFF.toByte()
        for (i in 0 until 16) {
            System.arraycopy(macBytes, 0, packet, 6 + i * 6, 6)
        }
        return packet
    }

    fun sendMagicPacket(mac: String, port: Int = 9): Boolean {
        val payload = runCatching { buildMagicPacket(mac) }.getOrNull() ?: return false
        val targets = LinkedHashSet<InetAddress>()
        runCatching { targets.add(InetAddress.getByName("255.255.255.255")) }
        runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces()
            while (ifaces != null && ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                for (addr in iface.interfaceAddresses) {
                    addr.broadcast?.let(targets::add)
                }
            }
        }
        var sent = 0
        DatagramSocket().use { socket ->
            socket.broadcast = true
            for (target in targets) {
                runCatching {
                    socket.send(DatagramPacket(payload, payload.size, target, port))
                    sent++
                }
            }
        }
        return sent > 0
    }
}
