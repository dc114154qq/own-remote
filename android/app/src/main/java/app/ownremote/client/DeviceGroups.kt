package app.ownremote.client

import java.util.UUID

internal data class DeviceGroup(val id: String, val name: String)

internal class DeviceGroups private constructor(
    private val names: Map<String, String>,
    private val assignments: Map<String, String>,
) {
    val groups: List<DeviceGroup> get() = names.map { (id, name) -> DeviceGroup(id, name) }
        .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })

    val assignedPeers: Set<String> get() = assignments.keys

    fun groupFor(peer: String): DeviceGroup? = assignments[peer]?.let { id ->
        names[id]?.let { DeviceGroup(id, it) }
    }

    fun create(name: String): Pair<DeviceGroups, DeviceGroup> {
        val group = DeviceGroup(UUID.randomUUID().toString(), checkedName(name))
        return DeviceGroups(names + (group.id to group.name), assignments) to group
    }

    fun rename(id: String, name: String): DeviceGroups {
        require(id in names) { "该分组已删除" }
        return DeviceGroups(names + (id to checkedName(name, except = id)), assignments)
    }

    fun delete(id: String): DeviceGroups = DeviceGroups(names - id, assignments.filterValues { it != id })

    fun assign(peer: String, groupId: String?): DeviceGroups {
        require(peerPattern.matches(peer)) { "设备标识无效" }
        require(groupId == null || groupId in names) { "该分组已删除" }
        val updated = if (groupId == null) assignments - peer else assignments + (peer to groupId)
        return DeviceGroups(names, updated)
    }

    fun encode(): Set<String> = buildSet {
        names.forEach { (id, name) -> add("group|$id|$name") }
        assignments.forEach { (peer, id) -> add("device|$peer|$id") }
    }

    private fun checkedName(value: String, except: String? = null): String {
        val name = value.trim()
        require(validLengthAndCharacters(name)) { "填写 1–$maxNameLength 个字符的分组名称" }
        require(name !in reservedNames) { "该名称由设备列表使用" }
        require(names.none { (id, existing) -> id != except && existing.equals(name, ignoreCase = true) }) {
            "该名称已被使用"
        }
        return name
    }

    companion object {
        const val ungroupedName = "未分组"
        const val allDevicesName = "全部设备"
        const val createGroupName = "新建分组"
        private const val maxNameLength = 24
        private val reservedNames = setOf(ungroupedName, allDevicesName, createGroupName)
        private val idPattern = Regex("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
        private val peerPattern = Regex("[A-Za-z0-9_-]{43}")

        fun decode(rows: Set<String>): DeviceGroups {
            val names = linkedMapOf<String, String>()
            val assignments = mutableMapOf<String, String>()
            for (row in rows) {
                val fields = row.split('|', limit = 3)
                if (fields.size != 3) continue
                val (kind, key, value) = fields
                if (kind == "group" && idPattern.matches(key)) {
                    val name = value.trim()
                    if (validLengthAndCharacters(name) && name !in reservedNames &&
                        names.values.none { it.equals(name, ignoreCase = true) }) names[key] = name
                } else if (kind == "device" && peerPattern.matches(key) && idPattern.matches(value)) {
                    assignments[key] = value
                }
            }
            return DeviceGroups(names, assignments.filterValues { it in names })
        }

        private fun validLengthAndCharacters(name: String): Boolean =
            name.length in 1..maxNameLength && name.none(Char::isISOControl)
    }
}
