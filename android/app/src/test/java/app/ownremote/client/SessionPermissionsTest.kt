package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionPermissionsTest {
    @Test
    fun verifiesSignedAuthorizedScopesIndependentlyOfOrdinaryDesktopScopes() {
        val granted = setOf("view", "input")
        val expected = SessionPermissions(input = true, files = true)
        assertEquals(expected, verifiedAuthorizedPermissions(granted, listOf("view", "files", "input")))
        assertNull(verifiedAuthorizedPermissions(granted, listOf("view", "files")))
        assertNull(verifiedAuthorizedPermissions(granted, listOf("view", "input", "files", "files")))
        assertNull(verifiedAuthorizedPermissions(granted, listOf("view", "input", "shell")))
        assertNull(verifiedAuthorizedPermissions(granted, listOf("view", "input", true)))
        assertNull(verifiedAuthorizedPermissions(granted, null))
    }

    @Test
    fun preservesAllScopesIndividuallyIncludingViewOnly() {
        for (mask in 0..7) {
            val value = SessionPermissions(mask and 1 != 0, mask and 2 != 0, mask and 4 != 0)
            assertEquals(value, SessionPermissions.decode(value.encode()))
            assertEquals(value, SessionPermissions.fromScopes(value.scopes().toSet()))
        }
        assertEquals(listOf("view"), SessionPermissions(false).scopes())
    }

    @Test
    fun oneTapViewingPreservesTheNormalDefaultWithoutRestoringRevokedScopes() {
        val normal = SessionPermissions(input = true, clipboard = true)
        val viewOnly = SessionPermissions.viewOnly
        assertEquals(listOf("view"), viewOnly.scopes())
        assertEquals(normal, rememberedViewingDefault(normal, null))
        assertEquals(normal, rememberedViewingDefault(normal, normal.copy(files = true)))
        assertEquals(normal.copy(clipboard = false), rememberedViewingDefault(normal, SessionPermissions()))
        assertEquals(viewOnly, rememberedViewingDefault(normal, viewOnly))
        assertEquals(viewOnly, rememberedViewingDefault(viewOnly, normal))
    }

    @Test
    fun onlyVerifiedGrantEnablesQuickConnectAndNeverExpandsScope() {
        val granted = SessionPermissions(input = false, clipboard = true)
        assertEquals(granted, SessionPermissions.decode(verifiedReconnectMask(-1, true, granted)))
        assertNull(SessionPermissions.decode(verifiedReconnectMask(granted.encode(), false, granted)))
        assertNull(SessionPermissions.decode(verifiedReconnectMask(granted.encode(), null, granted)))
        assertNull(SessionPermissions.decode(verifiedReconnectMask(-1, null, granted)))
        assertEquals(0, verifiedReconnectMask(0, null, granted))
        assertNull(SessionPermissions.decode(Int.MAX_VALUE))
    }
}
