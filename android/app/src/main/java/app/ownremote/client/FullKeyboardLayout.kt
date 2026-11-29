package app.ownremote.client

internal enum class FullKeyboardPage(val title: String) {
    MAIN("主键盘"),
    NUMPAD("数字小键盘"),
    FUNC("功能 / 导航"),
}

internal data class FullKeySpec(
    val label: String,
    val code: String,
    val weight: Float = 1f,
    val isModifier: Boolean = false,
)

internal object FullKeyboardLayout {
    private val mainRows: List<List<FullKeySpec>> = listOf(
        listOf(
            FullKeySpec("Esc", "Escape", 1.1f),
            FullKeySpec("1", "Digit1"), FullKeySpec("2", "Digit2"), FullKeySpec("3", "Digit3"),
            FullKeySpec("4", "Digit4"), FullKeySpec("5", "Digit5"), FullKeySpec("6", "Digit6"),
            FullKeySpec("7", "Digit7"), FullKeySpec("8", "Digit8"), FullKeySpec("9", "Digit9"),
            FullKeySpec("0", "Digit0"), FullKeySpec("-", "Minus"), FullKeySpec("=", "Equal"),
            FullKeySpec("⌫", "Backspace", 1.5f),
        ),
        listOf(
            FullKeySpec("Tab", "Tab", 1.3f),
            FullKeySpec("Q", "KeyQ"), FullKeySpec("W", "KeyW"), FullKeySpec("E", "KeyE"),
            FullKeySpec("R", "KeyR"), FullKeySpec("T", "KeyT"), FullKeySpec("Y", "KeyY"),
            FullKeySpec("U", "KeyU"), FullKeySpec("I", "KeyI"), FullKeySpec("O", "KeyO"),
            FullKeySpec("P", "KeyP"), FullKeySpec("[", "BracketLeft"), FullKeySpec("]", "BracketRight"),
            FullKeySpec("\\", "Backslash", 1.1f),
        ),
        listOf(
            FullKeySpec("Caps", "CapsLock", 1.5f),
            FullKeySpec("A", "KeyA"), FullKeySpec("S", "KeyS"), FullKeySpec("D", "KeyD"),
            FullKeySpec("F", "KeyF"), FullKeySpec("G", "KeyG"), FullKeySpec("H", "KeyH"),
            FullKeySpec("J", "KeyJ"), FullKeySpec("K", "KeyK"), FullKeySpec("L", "KeyL"),
            FullKeySpec(";", "Semicolon"), FullKeySpec("'", "Quote"),
            FullKeySpec("Enter", "Enter", 1.8f),
        ),
        listOf(
            FullKeySpec("Shift", "ShiftLeft", 1.7f, isModifier = true),
            FullKeySpec("Z", "KeyZ"), FullKeySpec("X", "KeyX"), FullKeySpec("C", "KeyC"),
            FullKeySpec("V", "KeyV"), FullKeySpec("B", "KeyB"), FullKeySpec("N", "KeyN"),
            FullKeySpec("M", "KeyM"), FullKeySpec(",", "Comma"), FullKeySpec(".", "Period"),
            FullKeySpec("/", "Slash"), FullKeySpec("↑", "ArrowUp"), FullKeySpec("Del", "Delete", 1.1f),
        ),
        listOf(
            FullKeySpec("Ctrl", "ControlLeft", 1.3f, isModifier = true),
            FullKeySpec("Win", "MetaLeft", 1.1f, isModifier = true),
            FullKeySpec("Alt", "AltLeft", 1.2f, isModifier = true),
            FullKeySpec("Space", "Space", 4.0f),
            FullKeySpec("菜单", "ContextMenu", 1.1f),
            FullKeySpec("←", "ArrowLeft"), FullKeySpec("↓", "ArrowDown"), FullKeySpec("→", "ArrowRight"),
        ),
    )

    private val numpadRows: List<List<FullKeySpec>> = listOf(
        listOf(
            FullKeySpec("Num", "NumLock"),
            FullKeySpec("/", "NumpadDivide"),
            FullKeySpec("*", "NumpadMultiply"),
            FullKeySpec("-", "NumpadSubtract"),
            FullKeySpec("⌫", "Backspace"),
        ),
        listOf(
            FullKeySpec("7", "Numpad7"),
            FullKeySpec("8", "Numpad8"),
            FullKeySpec("9", "Numpad9"),
            FullKeySpec("+", "NumpadAdd"),
            FullKeySpec("Home", "Home"),
        ),
        listOf(
            FullKeySpec("4", "Numpad4"),
            FullKeySpec("5", "Numpad5"),
            FullKeySpec("6", "Numpad6"),
            FullKeySpec("Enter", "NumpadEnter"),
            FullKeySpec("PgUp", "PageUp"),
        ),
        listOf(
            FullKeySpec("1", "Numpad1"),
            FullKeySpec("2", "Numpad2"),
            FullKeySpec("3", "Numpad3"),
            FullKeySpec("0", "Numpad0", 1.2f),
            FullKeySpec(".", "NumpadDecimal"),
            FullKeySpec("PgDn", "PageDown"),
        ),
    )

    private val funcRows: List<List<FullKeySpec>> = listOf(
        listOf(
            FullKeySpec("Esc", "Escape"),
            FullKeySpec("F1", "F1"), FullKeySpec("F2", "F2"), FullKeySpec("F3", "F3"),
            FullKeySpec("F4", "F4"), FullKeySpec("F5", "F5"), FullKeySpec("F6", "F6"),
        ),
        listOf(
            FullKeySpec("F7", "F7"), FullKeySpec("F8", "F8"), FullKeySpec("F9", "F9"),
            FullKeySpec("F10", "F10"), FullKeySpec("F11", "F11"), FullKeySpec("F12", "F12"),
            FullKeySpec("PrtSc", "PrintScreen"),
        ),
        listOf(
            FullKeySpec("Ins", "Insert"), FullKeySpec("Home", "Home"), FullKeySpec("PgUp", "PageUp"),
            FullKeySpec("Del", "Delete"), FullKeySpec("End", "End"), FullKeySpec("PgDn", "PageDown"),
            FullKeySpec("Pause", "Pause"),
        ),
        listOf(
            FullKeySpec("Ctrl", "ControlLeft", isModifier = true),
            FullKeySpec("Alt", "AltLeft", isModifier = true),
            FullKeySpec("Shift", "ShiftLeft", isModifier = true),
            FullKeySpec("Win", "MetaLeft", isModifier = true),
            FullKeySpec("Tab", "Tab"),
            FullKeySpec("`", "Backquote"),
            FullKeySpec("ScrLk", "ScrollLock"),
        ),
    )

    val pages: Map<FullKeyboardPage, List<List<FullKeySpec>>> = mapOf(
        FullKeyboardPage.MAIN to mainRows,
        FullKeyboardPage.NUMPAD to numpadRows,
        FullKeyboardPage.FUNC to funcRows,
    )

    fun allKeys(): List<FullKeySpec> = pages.values.flatten().flatten()

    fun allKeysValid(): Boolean = allKeys().all { it.code in GameLayout.keyLabels }
}
