package app.ownremote.client

internal val keyboardModifiers = setOf(
    "ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight",
)
private val keyToken = Regex("[A-Za-z0-9]{2,32}")

internal fun normalizeChord(keys: List<String>): List<String>? {
    val unique = keys.distinct()
    if (unique.size !in 1..4 || unique.any { !keyToken.matches(it) }) return null
    val modifiers = unique.filter { it in keyboardModifiers }
    val primary = unique.filterNot { it in keyboardModifiers }
    if (primary.size > 1 || (primary.isEmpty() && modifiers.size != 1)) return null
    if (primary.firstOrNull() == "Delete" &&
        modifiers.any { it.startsWith("Control") } && modifiers.any { it.startsWith("Alt") }
    ) return null
    return modifiers + primary
}

internal fun isImeEnterCommit(text: String): Boolean = text == "\n" || text == "\r" || text == "\r\n"

internal fun committedTextChunks(text: String): List<String> = buildList {
    var from = 0
    while (from < text.length) {
        var end = minOf(from + 512, text.length)
        if (end < text.length && Character.isSurrogatePair(text[end - 1], text[end])) end--
        add(text.substring(from, end))
        from = end
    }
}
