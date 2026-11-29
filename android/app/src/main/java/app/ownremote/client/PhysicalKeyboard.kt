package app.ownremote.client

import android.view.KeyEvent

private val characterKeys = ('A'..'Z').map { "Key$it" to it.toString() } +
    (0..9).map { "Digit$it" to it.toString() }
private val functionKeys = (1..12).map { "F$it" to "F$it" }
private val navigationKeys = listOf(
    "Enter" to "Enter", "Tab" to "Tab", "Space" to "空格", "Backspace" to "退格",
    "Delete" to "Delete", "Escape" to "Esc", "Insert" to "Insert", "Home" to "Home", "End" to "End",
    "PageUp" to "Page Up", "PageDown" to "Page Down", "ArrowLeft" to "←", "ArrowUp" to "↑",
    "ArrowRight" to "→", "ArrowDown" to "↓", "CapsLock" to "Caps Lock", "NumLock" to "Num Lock",
    "ScrollLock" to "Scroll Lock", "Pause" to "Pause", "PrintScreen" to "Print Screen",
    "ContextMenu" to "菜单键",
)
private val modifierKeys = listOf(
    "ControlLeft" to "左 Ctrl", "ControlRight" to "右 Ctrl", "AltLeft" to "左 Alt", "AltRight" to "右 Alt",
    "ShiftLeft" to "左 Shift", "ShiftRight" to "右 Shift", "MetaLeft" to "左 Win", "MetaRight" to "右 Win",
)
private val punctuationKeys = listOf(
    "Comma" to ",", "Period" to ".", "Slash" to "/", "Semicolon" to ";", "Quote" to "'",
    "BracketLeft" to "[", "BracketRight" to "]", "Backslash" to "\\", "Backquote" to "`",
    "Equal" to "=", "Minus" to "-",
)
private val numberPadKeys = (0..9).map { "Numpad$it" to "小键盘 $it" } + listOf(
    "NumpadEnter" to "小键盘 Enter", "NumpadAdd" to "小键盘 +", "NumpadSubtract" to "小键盘 -",
    "NumpadMultiply" to "小键盘 *", "NumpadDivide" to "小键盘 /", "NumpadDecimal" to "小键盘 .",
)

internal val physicalKeyLabels: Map<String, String> =
    (characterKeys + functionKeys + navigationKeys + modifierKeys + punctuationKeys + numberPadKeys).toMap()
internal const val maxPhysicalOverrides = 32

internal fun parsePhysicalKeyMap(values: Set<String>): Map<String, String> {
    if (values.size > maxPhysicalOverrides) return emptyMap()
    val map = linkedMapOf<String, String>()
    for (value in values) {
        val pair = value.split('>', limit = 3)
        if (pair.size != 2) return emptyMap()
        val (source, target) = pair
        if (source !in physicalKeyLabels || target !in physicalKeyLabels || source == target ||
            map.put(source, target) != null) return emptyMap()
    }
    return map
}

internal fun physicalKeyCode(key: Int): String? = when (key) {
    in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> "Key" + ('A' + (key - KeyEvent.KEYCODE_A))
    in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> "Digit${key - KeyEvent.KEYCODE_0}"
    in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 -> "F${key - KeyEvent.KEYCODE_F1 + 1}"
    in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> "Numpad${key - KeyEvent.KEYCODE_NUMPAD_0}"
    KeyEvent.KEYCODE_ENTER -> "Enter"
    KeyEvent.KEYCODE_TAB -> "Tab"
    KeyEvent.KEYCODE_SPACE -> "Space"
    KeyEvent.KEYCODE_DEL -> "Backspace"
    KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
    KeyEvent.KEYCODE_ESCAPE -> "Escape"
    KeyEvent.KEYCODE_INSERT -> "Insert"
    KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
    KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
    KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
    KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
    KeyEvent.KEYCODE_MOVE_HOME -> "Home"
    KeyEvent.KEYCODE_MOVE_END -> "End"
    KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
    KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
    KeyEvent.KEYCODE_CTRL_LEFT -> "ControlLeft"
    KeyEvent.KEYCODE_CTRL_RIGHT -> "ControlRight"
    KeyEvent.KEYCODE_ALT_LEFT -> "AltLeft"
    KeyEvent.KEYCODE_ALT_RIGHT -> "AltRight"
    KeyEvent.KEYCODE_SHIFT_LEFT -> "ShiftLeft"
    KeyEvent.KEYCODE_SHIFT_RIGHT -> "ShiftRight"
    KeyEvent.KEYCODE_META_LEFT -> "MetaLeft"
    KeyEvent.KEYCODE_META_RIGHT -> "MetaRight"
    KeyEvent.KEYCODE_COMMA -> "Comma"
    KeyEvent.KEYCODE_PERIOD -> "Period"
    KeyEvent.KEYCODE_SLASH -> "Slash"
    KeyEvent.KEYCODE_SEMICOLON -> "Semicolon"
    KeyEvent.KEYCODE_APOSTROPHE -> "Quote"
    KeyEvent.KEYCODE_LEFT_BRACKET -> "BracketLeft"
    KeyEvent.KEYCODE_RIGHT_BRACKET -> "BracketRight"
    KeyEvent.KEYCODE_BACKSLASH -> "Backslash"
    KeyEvent.KEYCODE_GRAVE -> "Backquote"
    KeyEvent.KEYCODE_EQUALS -> "Equal"
    KeyEvent.KEYCODE_MINUS -> "Minus"
    KeyEvent.KEYCODE_CAPS_LOCK -> "CapsLock"
    KeyEvent.KEYCODE_NUM_LOCK -> "NumLock"
    KeyEvent.KEYCODE_SCROLL_LOCK -> "ScrollLock"
    KeyEvent.KEYCODE_BREAK -> "Pause"
    KeyEvent.KEYCODE_SYSRQ -> "PrintScreen"
    KeyEvent.KEYCODE_MENU -> "ContextMenu"
    KeyEvent.KEYCODE_NUMPAD_ENTER -> "NumpadEnter"
    KeyEvent.KEYCODE_NUMPAD_ADD -> "NumpadAdd"
    KeyEvent.KEYCODE_NUMPAD_SUBTRACT -> "NumpadSubtract"
    KeyEvent.KEYCODE_NUMPAD_MULTIPLY -> "NumpadMultiply"
    KeyEvent.KEYCODE_NUMPAD_DIVIDE -> "NumpadDivide"
    KeyEvent.KEYCODE_NUMPAD_DOT -> "NumpadDecimal"
    else -> null
}

internal data class PhysicalKeySource(val device: Int, val key: Int) {
    constructor(device: Int, scanCode: Int, keyCode: Int) : this(device, if (scanCode != 0) scanCode else -keyCode)
}

internal class PhysicalKeyState(private val send: (String, Boolean) -> Boolean) {
    private val held = mutableMapOf<PhysicalKeySource, String>()
    private val references = mutableMapOf<String, Int>()
    private var overrides: Map<String, String> = emptyMap()

    fun setOverrides(next: Map<String, String>) {
        overrides = next
    }

    fun handle(source: PhysicalKeySource, code: String, down: Boolean, repeat: Boolean, enabled: Boolean,
        remap: Boolean = true): Boolean {
        if (!enabled) return false
        if (down) {
            if (repeat || source in held) return true
            val target = if (remap) overrides[code] ?: code else code
            val count = references[target] ?: 0
            if (count == 0 && !send(target, true)) return false
            held[source] = target
            references[target] = count + 1
        } else {
            val target = held.remove(source) ?: return true
            val count = references.getValue(target)
            if (count == 1) {
                references.remove(target)
                return send(target, false)
            }
            references[target] = count - 1
        }
        return true
    }

    fun clear() {
        held.clear()
        references.clear()
    }

    fun forgetDevice(device: Int) {
        for (source in held.keys.filter { it.device == device }) {
            handle(source, "", down = false, repeat = false, enabled = true)
        }
    }
}
