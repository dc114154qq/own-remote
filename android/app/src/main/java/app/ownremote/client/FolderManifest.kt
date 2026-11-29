package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import java.text.Normalizer
import java.util.Locale

internal const val folderHelloId = "AAAAAAAAAAAAAAAAAAAAAA"
internal const val folderManifestBytes = 131_072
internal const val folderMaxEntries = 512
internal const val folderMaxDepth = 12
internal const val folderMaxPath = 220
internal const val folderMaxFileBytes = 4L * 1024L * 1024L * 1024L
internal const val folderMaxBytes = 16L * 1024L * 1024L * 1024L

internal val folderIdPattern = Regex("[A-Za-z0-9_-]{22}")
private val folderHashPattern = Regex("[0-9a-f]{64}")
private val reservedFolderName = Regex("CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\\$|CONOUT\\$")

internal data class FolderEntry(val parts: List<String>, val size: Long? = null, val sha256: String? = null) {
    fun json(): JSONObject = JSONObject().put("type", if (size == null) "dir" else "file")
        .put("parts", JSONArray(parts)).also { value ->
            if (size != null) value.put("size", size).put("sha256", sha256)
        }
}

internal data class FolderOffer(val id: String, val name: String, val entries: List<FolderEntry>) {
    val fileIndices = entries.indices.filter { entries[it].size != null }
    val size = entries.sumOf { it.size ?: 0L }

    fun json(): JSONObject = JSONObject().put("type", "folder-offer").put("id", id).put("name", name)
        .put("entries", JSONArray(entries.map(FolderEntry::json)))
}

internal fun folderPathKey(value: String): String = value.uppercase(Locale.ROOT)

internal fun validFolderComponent(name: String): Boolean {
    if (name.length !in 1..128 || name.last() == '.' || folderEdgeSpace(name.first()) ||
        folderEdgeSpace(name.last()) || !Normalizer.isNormalized(name, Normalizer.Form.NFC) ||
        reservedFolderName.matches(folderPathKey(name.substringBefore('.').trimEnd(' ')))) return false
    var index = 0
    while (index < name.length) {
        val char = name[index++]
        if (char.code < 32 || char.code == 127 || char in "<>:\"/\\|?*") return false
        if (char.isHighSurrogate()) {
            if (index == name.length || !name[index++].isLowSurrogate()) return false
        } else if (char.isLowSurrogate()) return false
    }
    return true
}

private fun folderEdgeSpace(char: Char): Boolean = char in '\u2000'..'\u200a' || char in
    " \u0085\u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"

internal fun folderWireInteger(value: Any?): Long? {
    val number = value as? Number ?: return null
    return number.toLong().takeIf { it.toDouble() == number.toDouble() }
}

internal fun parseFolderOffer(event: JSONObject, id: String, packetBytes: Int): FolderOffer? {
    val name = event.opt("name") as? String ?: return null
    val list = event.optJSONArray("entries") ?: return null
    if (id == folderHelloId || !folderIdPattern.matches(id) || packetBytes > folderManifestBytes ||
        !validFolderComponent(name) || list.length() > folderMaxEntries) return null
    val directories = HashSet<String>()
    val seen = HashSet<String>()
    val entries = ArrayList<FolderEntry>(list.length())
    var sizeTotal = 0L
    for (index in 0 until list.length()) {
        val entry = list.optJSONObject(index) ?: return null
        val path = entry.optJSONArray("parts") ?: return null
        if (path.length() !in 1..folderMaxDepth) return null
        val parts = (0 until path.length()).map { part ->
            (path.opt(part) as? String)?.takeIf(::validFolderComponent) ?: return null
        }
        val relative = parts.joinToString("/")
        if (name.length + 1 + relative.length > folderMaxPath || !seen.add(folderPathKey(relative)) ||
            (parts.size > 1 && parts.dropLast(1).joinToString("/") !in directories)) return null
        entries += when (entry.opt("type")) {
            "dir" -> {
                if (entry.has("size") || entry.has("sha256")) return null
                directories.add(relative)
                FolderEntry(parts)
            }
            "file" -> {
                val size = folderWireInteger(entry.opt("size"))?.takeIf { it in 0..folderMaxFileBytes } ?: return null
                val hash = (entry.opt("sha256") as? String)?.takeIf(folderHashPattern::matches) ?: return null
                sizeTotal += size
                if (sizeTotal > folderMaxBytes) return null
                FolderEntry(parts, size, hash)
            }
            else -> return null
        }
    }
    return FolderOffer(id, name, entries)
}
