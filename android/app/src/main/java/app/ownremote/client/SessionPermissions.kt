package app.ownremote.client

internal data class SessionPermissions(
    val input: Boolean = true,
    val clipboard: Boolean = false,
    val files: Boolean = false,
) {
    fun scopes(): List<String> = buildList {
        add("view")
        if (input) add("input")
        if (clipboard) add("clipboard")
        if (files) add("files")
    }

    fun encode(): Int =
        VIEW or (if (input) INPUT else 0) or (if (clipboard) CLIPBOARD else 0) or (if (files) FILES else 0)

    companion object {
        val viewOnly = SessionPermissions(input = false)
        val filesOnly = SessionPermissions(input = false, files = true)

        private const val VIEW = 1
        private const val INPUT = 2
        private const val CLIPBOARD = 4
        private const val FILES = 8
        private const val ALL = VIEW or INPUT or CLIPBOARD or FILES

        fun fromScopes(granted: Set<String>) =
            SessionPermissions("input" in granted, "clipboard" in granted, "files" in granted)

        fun decode(value: Int): SessionPermissions? {
            if ((value and VIEW) == 0 || (value and ALL) != value) return null
            return SessionPermissions((value and INPUT) != 0, (value and CLIPBOARD) != 0, (value and FILES) != 0)
        }
    }
}

// A pinned identity predates saved reconnect permissions. Absence of a signed claim
// preserves legacy manual connections but cannot create or extend one-tap access.
internal fun verifiedReconnectMask(previous: Int, remembered: Boolean?, granted: SessionPermissions): Int =
    when (remembered) {
        true -> granted.encode()
        false -> 0
        null -> if (previous == 0) 0 else -1
    }

internal fun verifiedAuthorizedPermissions(granted: Set<String>, advertised: List<Any?>?): SessionPermissions? {
    if (advertised == null || advertised.size !in 1..4) return null
    val scopes = advertised.filterIsInstance<String>().toSet()
    if (scopes.size != advertised.size || "view" !in scopes || !scopes.containsAll(granted)) return null
    val permissions = SessionPermissions.fromScopes(scopes)
    return permissions.takeIf { it.scopes().toSet() == scopes }
}

internal fun rememberedViewingDefault(
    previous: SessionPermissions,
    authorized: SessionPermissions?,
): SessionPermissions = if (authorized == null) previous else SessionPermissions.fromScopes(
    previous.scopes().intersect(authorized.scopes().toSet()),
)
