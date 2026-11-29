package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FolderManifestTest {
    private val id = "AQAAAAAAAAAAAAAAAAAAAA"
    private val sha256 = "a".repeat(64)

    private fun parse(vararg entries: FolderEntry, name: String = "传输📂"): FolderOffer? {
        val wire = FolderOffer(id, name, entries.toList()).json()
        return parseFolderOffer(wire, id, wire.toString().toByteArray(Charsets.UTF_8).size)
    }

    @Test
    fun preservesEmptyDirectoriesAndZeroByteMembersInManifestOrder() {
        val entries = arrayOf(
            FolderEntry(listOf("空目录")),
            FolderEntry(listOf("区")),
            FolderEntry(listOf("区", "测试.txt"), 0, sha256),
            FolderEntry(listOf("测试.txt"), 5, sha256),
        )
        val result = checkNotNull(parse(*entries))
        assertEquals(entries.toList(), result.entries)
        assertEquals(listOf(2, 3), result.fileIndices)
        assertEquals(5L, result.size)
        assertNotNull(parse())
    }

    @Test
    fun rejectsCrossPlatformAmbiguousPathsAndDeviceNames() {
        val invalid = listOf(".", "..", "b\\a", "b/a", "C:boom", "abc<z", "foo.", " foo", "x\u0085", "\ufeffx",
            "a\u0000b", "a\u007fb", "a\ud800", "a\udc00", "e\u0301", "con.txt", "PrN", "LPT².log", "COM1 .doc",
            "conout\$.x", "j".repeat(129))
        invalid.forEach { assertFalse(it, validFolderComponent(it)) }
        assertTrue(validFolderComponent("é中文📂"))
        assertNull(parse(FolderEntry(listOf("Dir")), FolderEntry(listOf("dir"))))
        assertNull(parse(FolderEntry(listOf("Dir")), FolderEntry(listOf("dir", "child"))))
        assertNull(parse(FolderEntry(listOf("dir", "child")), FolderEntry(listOf("dir"))))
        assertNull(parse(FolderEntry(listOf("dir"), 1L, sha256), FolderEntry(listOf("dir", "child"))))
    }

    @Test
    fun manifestEnforcesIndependentByteCountPathAndSizeLimits() {
        val entries = (1..5).map { FolderEntry(listOf("file-$it"), folderMaxFileBytes, sha256) }
        assertNotNull(parse(*entries.take(4).toTypedArray()))
        assertNull(parse(*entries.toTypedArray()))
        assertNull(parse(FolderEntry(listOf("x"), folderMaxFileBytes + 1, sha256)))
        assertNotNull(parse(FolderEntry(listOf("b".repeat(91))), name = "a".repeat(128)))
        assertNull(parse(FolderEntry(listOf("b".repeat(92))), name = "a".repeat(128)))
        val level = (1..13).map { FolderEntry((1..it).map(Int::toString)) }
        assertNotNull(parse(*level.take(12).toTypedArray()))
        assertNull(parse(*level.toTypedArray()))
        val small = FolderOffer(id, "中文", emptyList()).json()
        assertNotNull(parseFolderOffer(small, id, folderManifestBytes))
        assertNull(parseFolderOffer(small, id, folderManifestBytes + 1))
        assertNull(parseFolderOffer(small, folderHelloId, 30))
        assertNull(parse(*(1..513).map { FolderEntry(listOf("dir-$it")) }.toTypedArray()))
        val malformed = JSONObject().put("name", "root").put("entries", JSONArray().put(JSONObject()
            .put("type", "file").put("parts", JSONArray(listOf("file"))).put("size", "4").put("sha256", sha256)))
        assertNull(parseFolderOffer(malformed, id, 128))
    }
}
