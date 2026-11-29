package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DeviceGroupsTest {
    private val firstPeer = "A".repeat(43)
    private val secondPeer = "B".repeat(43)

    @Test fun assignsByDeviceIdAndKeepsMembershipAfterRenameAndReload() {
        val (created, group) = DeviceGroups.decode(emptySet()).create(" 家里 ")
        val assigned = created.assign(firstPeer, group.id).assign(secondPeer, group.id)
        val renamed = assigned.rename(group.id, "客厅|书房")
        val reloaded = DeviceGroups.decode(renamed.encode())

        assertEquals(listOf(DeviceGroup(group.id, "客厅|书房")), reloaded.groups)
        assertEquals(reloaded.groups.single(), reloaded.groupFor(firstPeer))
        assertEquals(reloaded.groups.single(), reloaded.groupFor(secondPeer))
    }

    @Test fun deletingOneGroupReturnsItsDevicesToUngrouped() {
        val (created, home) = DeviceGroups.decode(emptySet()).create("家里")
        val (both, office) = created.create("公司")
        val assigned = both.assign(firstPeer, home.id).assign(secondPeer, office.id)
        val updated = DeviceGroups.decode(assigned.delete(home.id).encode())

        assertEquals(listOf(office), updated.groups)
        assertNull(updated.groupFor(firstPeer))
        assertEquals(office, updated.groupFor(secondPeer))
        assertNull(updated.assign(secondPeer, null).groupFor(secondPeer))
    }

    @Test fun rejectsCollidingReservedAndInvalidGroupNames() {
        val (created, office) = DeviceGroups.decode(emptySet()).create("Office")
        assertThrows(IllegalArgumentException::class.java) { created.create(" office ") }
        assertThrows(IllegalArgumentException::class.java) { created.rename(office.id, "未分组") }
        assertThrows(IllegalArgumentException::class.java) { created.create("a\nb") }
        assertThrows(IllegalArgumentException::class.java) { created.assign(firstPeer, "missing") }
        assertEquals("office", created.rename(office.id, "office").groups.single().name)
    }

    @Test fun ignoresStaleMembershipAndDefaultsOldDevicesToUngrouped() {
        val restored = DeviceGroups.decode(setOf("device|$firstPeer|00000000-0000-0000-0000-000000000000", "broken"))
        assertEquals(emptyList<DeviceGroup>(), restored.groups)
        assertNull(restored.groupFor(firstPeer))
        assertNull(restored.groupFor(secondPeer))
    }
}
