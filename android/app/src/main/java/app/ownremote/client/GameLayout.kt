package app.ownremote.client

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

internal data class MacroStep(
    val code: String,
    val delayMs: Int = 40,
    val isMouse: Boolean = false,
    val mouseButton: Int = 0,
)

internal sealed interface GameBinding {
    val label: String

    data class Key(val code: String) : GameBinding {
        override val label: String get() = GameLayout.keyLabels[code] ?: code
    }

    data class Mouse(val button: Int) : GameBinding {
        override val label: String get() = GameLayout.mouseLabels[button].orEmpty()
    }

    data object Wasd : GameBinding {
        override val label = "WASD"
    }

    data class Macro(
        val name: String,
        val steps: List<MacroStep>,
    ) : GameBinding {
        override val label: String get() = name
    }
}

// Centers and sizes are fractions of the usable game overlay in the current orientation.
internal data class GameControl(
    val id: String,
    val binding: GameBinding,
    val x: Float,
    val y: Float,
    val width: Float,
    val height: Float,
    val alpha: Float = 1f,
    val floating: Boolean = false,
) {
    fun fitted(): GameControl {
        val fittedWidth = width.coerceIn(GameLayout.MIN_SIZE, GameLayout.MAX_SIZE)
        val fittedHeight = height.coerceIn(GameLayout.MIN_SIZE, GameLayout.MAX_SIZE)
        return copy(
            x = x.coerceIn(fittedWidth / 2, 1 - fittedWidth / 2),
            y = y.coerceIn(fittedHeight / 2, 1 - fittedHeight / 2),
            width = fittedWidth,
            height = fittedHeight,
            alpha = alpha.coerceIn(GameLayout.MIN_ALPHA, 1f),
            floating = floating && binding == GameBinding.Wasd,
        )
    }
}

internal data class GamePreset(
    val name: String,
    val category: String,
    val tags: List<String>,
    val controls: List<GameControl>,
)

internal object GameLayout {
    const val MAX_CONTROLS = 32
    const val MAX_MACRO_STEPS = 8
    const val MIN_SIZE = .045f
    const val MAX_SIZE = .55f
    const val MIN_ALPHA = .25f
    const val MAX_ENCODED_LENGTH = 24_000
    private const val VERSION = 1
    private val controlId = Regex("[a-zA-Z0-9_-]{1,40}")

    // Keep these DOM codes in sync with the Windows RemoteInput key map.
    internal val keyLabels = buildMap {
        for (key in 'A'..'Z') put("Key$key", key.toString())
        for (key in 0..9) put("Digit$key", key.toString())
        for (key in 1..24) put("F$key", "F$key")
        putAll(mapOf(
            "Escape" to "Esc", "Tab" to "Tab", "Space" to "空格", "Enter" to "Enter",
            "Backspace" to "退格", "Delete" to "Del", "Insert" to "Ins", "Home" to "Home",
            "End" to "End", "PageUp" to "PgUp", "PageDown" to "PgDn",
            "ArrowLeft" to "←", "ArrowRight" to "→", "ArrowUp" to "↑", "ArrowDown" to "↓",
            "ShiftLeft" to "Shift", "ShiftRight" to "右 Shift", "ControlLeft" to "Ctrl",
            "ControlRight" to "右 Ctrl", "AltLeft" to "Alt", "AltRight" to "右 Alt",
            "MetaLeft" to "Win", "MetaRight" to "右 Win", "ContextMenu" to "菜单键",
            "CapsLock" to "Caps Lock", "NumLock" to "Num Lock", "ScrollLock" to "Scroll Lock",
            "PrintScreen" to "PrtSc", "Pause" to "Pause",
            "Semicolon" to ";", "Equal" to "=", "Comma" to ",", "Minus" to "-",
            "Period" to ".", "Slash" to "/", "Backquote" to "`", "BracketLeft" to "[",
            "Backslash" to "\\", "BracketRight" to "]", "Quote" to "'", "IntlBackslash" to "国际 \\",
            "NumpadMultiply" to "小键盘 *", "NumpadAdd" to "小键盘 +", "NumpadSubtract" to "小键盘 -",
            "NumpadDecimal" to "小键盘 .", "NumpadDivide" to "小键盘 /", "NumpadEnter" to "小键盘 Enter",
        ))
        for (key in 0..9) put("Numpad$key", "小键盘 $key")
    }
    internal val mouseLabels = mapOf(0 to "左键", 1 to "中键", 2 to "右键")
    val keyBindings = keyLabels.keys.map { GameBinding.Key(it) }
    val mouseBindings = mouseLabels.keys.map { GameBinding.Mouse(it) }
    val builtInMacros = listOf(
        GameBinding.Macro("复制", listOf(MacroStep("ControlLeft", 15), MacroStep("KeyC", 45))),
        GameBinding.Macro("粘贴", listOf(MacroStep("ControlLeft", 15), MacroStep("KeyV", 45))),
        GameBinding.Macro("撤销", listOf(MacroStep("ControlLeft", 15), MacroStep("KeyZ", 45))),
        GameBinding.Macro("保存", listOf(MacroStep("ControlLeft", 15), MacroStep("KeyS", 45))),
        GameBinding.Macro("全选", listOf(MacroStep("ControlLeft", 15), MacroStep("KeyA", 45))),
        GameBinding.Macro("切窗", listOf(MacroStep("AltLeft", 15), MacroStep("Tab", 45))),
        GameBinding.Macro("跳蹲", listOf(MacroStep("Space", 55), MacroStep("ControlLeft", 80))),
        GameBinding.Macro("二连点", listOf(MacroStep("", 40, true, 0), MacroStep("", 60, true, 0))),
    )

    private val landscapeDefaults = listOf(
        key("escape", "Escape", .058f, .466f, .059f, .100f),
        key("tab", "Tab", .127f, .466f, .059f, .100f),
        key("shift", "ShiftLeft", .200f, .466f, .067f, .100f),
        key("ctrl", "ControlLeft", .274f, .466f, .062f, .100f),
        GameControl("wasd", GameBinding.Wasd, .118f, .744f, .190f, .411f, floating = true),
        key("q", "KeyQ", .730f, .722f, .062f, .122f),
        key("e", "KeyE", .802f, .722f, .062f, .122f),
        key("r", "KeyR", .874f, .722f, .062f, .122f),
        key("f", "KeyF", .946f, .722f, .062f, .122f),
        GameControl("mouse-left", GameBinding.Mouse(0), .765f, .878f, .079f, .144f),
        GameControl("mouse-right", GameBinding.Mouse(2), .855f, .878f, .079f, .144f),
        key("space", "Space", .950f, .878f, .092f, .144f),
    )
    private val portraitDefaults = listOf(
        key("escape", "Escape", .125f, .708f, .122f, .050f),
        key("tab", "Tab", .272f, .708f, .122f, .050f),
        key("shift", "ShiftLeft", .427f, .708f, .138f, .050f),
        key("ctrl", "ControlLeft", .581f, .708f, .130f, .050f),
        GameControl("wasd", GameBinding.Wasd, .230f, .852f, .370f, .170f, floating = true),
        key("q", "KeyQ", .512f, .824f, .120f, .058f),
        key("e", "KeyE", .652f, .824f, .120f, .058f),
        key("r", "KeyR", .792f, .824f, .120f, .058f),
        key("f", "KeyF", .932f, .824f, .120f, .058f),
        GameControl("mouse-left", GameBinding.Mouse(0), .577f, .914f, .130f, .068f),
        GameControl("mouse-right", GameBinding.Mouse(2), .731f, .914f, .130f, .068f),
        key("space", "Space", .896f, .914f, .160f, .068f),
    )

    private val landscapeMoba = listOf(
        GameControl("wasd", GameBinding.Wasd, .12f, .74f, .20f, .40f, floating = true),
        key("tab", "Tab", .07f, .45f, .07f, .10f),
        key("b", "KeyB", .66f, .88f, .07f, .12f),
        key("q", "KeyQ", .74f, .72f, .07f, .13f),
        key("w", "KeyW", .82f, .72f, .07f, .13f),
        key("e", "KeyE", .90f, .72f, .07f, .13f),
        key("r", "KeyR", .94f, .54f, .08f, .14f),
        key("d", "KeyD", .75f, .88f, .07f, .12f),
        key("f", "KeyF", .83f, .88f, .07f, .12f),
        GameControl("mouse-right", GameBinding.Mouse(2), .92f, .87f, .09f, .15f),
    )

    private val landscapeMmo = listOf(
        GameControl("wasd", GameBinding.Wasd, .11f, .73f, .19f, .39f, floating = true),
        key("tab", "Tab", .06f, .44f, .06f, .10f),
        key("shift", "ShiftLeft", .14f, .44f, .07f, .10f),
        key("d1", "Digit1", .52f, .88f, .06f, .12f),
        key("d2", "Digit2", .59f, .88f, .06f, .12f),
        key("d3", "Digit3", .66f, .88f, .06f, .12f),
        key("d4", "Digit4", .73f, .88f, .06f, .12f),
        key("d5", "Digit5", .80f, .88f, .06f, .12f),
        key("d6", "Digit6", .87f, .88f, .06f, .12f),
        key("f", "KeyF", .72f, .71f, .065f, .12f),
        key("e", "KeyE", .80f, .71f, .065f, .12f),
        key("q", "KeyQ", .88f, .71f, .065f, .12f),
        key("space", "Space", .95f, .86f, .08f, .14f),
        GameControl("mouse-left", GameBinding.Mouse(0), .94f, .68f, .08f, .13f),
    )

    private val landscapeRts = listOf(
        key("esc", "Escape", .06f, .46f, .065f, .10f),
        key("ctrl", "ControlLeft", .06f, .62f, .065f, .11f),
        key("shift", "ShiftLeft", .06f, .76f, .065f, .11f),
        key("alt", "AltLeft", .06f, .89f, .065f, .11f),
        key("g1", "Digit1", .15f, .89f, .06f, .11f),
        key("g2", "Digit2", .22f, .89f, .06f, .11f),
        key("g3", "Digit3", .29f, .89f, .06f, .11f),
        key("g4", "Digit4", .36f, .89f, .06f, .11f),
        key("a", "KeyA", .74f, .75f, .07f, .12f),
        key("s", "KeyS", .82f, .75f, .07f, .12f),
        key("h", "KeyH", .90f, .75f, .07f, .12f),
        GameControl("mouse-left", GameBinding.Mouse(0), .80f, .89f, .08f, .12f),
        GameControl("mouse-right", GameBinding.Mouse(2), .90f, .89f, .08f, .12f),
    )

    private val landscapeTurnBased = listOf(
        key("esc", "Escape", .08f, .86f, .08f, .12f, alpha = .85f),
        key("tab", "Tab", .18f, .86f, .08f, .12f, alpha = .85f),
        key("space", "Space", .30f, .86f, .11f, .12f, alpha = .85f),
        key("enter", "Enter", .43f, .86f, .10f, .12f, alpha = .85f),
        GameControl("dbl", builtInMacros[7], .70f, .86f, .10f, .12f, alpha = .9f),
        GameControl("alttab", builtInMacros[5], .82f, .86f, .09f, .12f, alpha = .85f),
        GameControl("mouse-right", GameBinding.Mouse(2), .93f, .86f, .08f, .12f, alpha = .85f),
    )

    private val landscapeOffice = listOf(
        GameControl("copy", builtInMacros[0], .08f, .86f, .09f, .11f, alpha = .85f),
        GameControl("paste", builtInMacros[1], .18f, .86f, .09f, .11f, alpha = .85f),
        GameControl("undo", builtInMacros[2], .28f, .86f, .09f, .11f, alpha = .85f),
        GameControl("save", builtInMacros[3], .38f, .86f, .09f, .11f, alpha = .85f),
        GameControl("alttab", builtInMacros[5], .48f, .86f, .09f, .11f, alpha = .85f),
        key("esc", "Escape", .62f, .86f, .08f, .11f, alpha = .85f),
        key("backspace", "Backspace", .72f, .86f, .09f, .11f, alpha = .85f),
        key("enter", "Enter", .83f, .86f, .10f, .11f, alpha = .85f),
        GameControl("mouse-right", GameBinding.Mouse(2), .93f, .86f, .08f, .11f, alpha = .85f),
    )

    private fun toPortraitStrip(controls: List<GameControl>): List<GameControl> = controls.mapIndexed { idx, c ->
        if (c.binding == GameBinding.Wasd) c.copy(x = 0.22f, y = 0.84f, width = 0.34f, height = 0.16f).fitted()
        else c.copy(x = 0.12f + (idx % 4) * 0.25f, y = 0.66f + (idx / 4) * 0.09f, width = 0.19f, height = 0.068f).fitted()
    }

    fun defaults(landscape: Boolean): List<GameControl> = if (landscape) landscapeDefaults else portraitDefaults

    fun presetCatalog(landscape: Boolean): List<GamePreset> = listOf(
        GamePreset("默认 FPS 方案", "射击", listOf("fps", "cs", "apex", "valorant", "枪战", "射击", "吃鸡"), defaults(landscape)),
        GamePreset("MOBA / 技能方案", "竞技", listOf("moba", "lol", "dota", "英雄联盟", "技能"),
            if (landscape) landscapeMoba else landscapeMoba.map { it.copy(y = (0.55f + it.y * 0.42f).coerceAtMost(0.94f)).fitted() }),
        GamePreset("MMORPG / 动作网游方案", "网游", listOf("mmo", "rpg", "wow", "魔兽", "原神", "黑神话", "动作", "剑网"),
            if (landscape) landscapeMmo else toPortraitStrip(landscapeMmo)),
        GamePreset("策略 / RTS 方案", "策略", listOf("rts", "sc2", "星际", "文明", "红警", "策略", "编队"),
            if (landscape) landscapeRts else toPortraitStrip(landscapeRts)),
        GamePreset("回合 / 挂机方案", "回合", listOf("回合", "卡牌", "梦幻", "崩铁", "炉石", "挂机", "连点"),
            if (landscape) landscapeTurnBased else toPortraitStrip(landscapeTurnBased)),
        GamePreset("办公快捷键方案", "办公", listOf("office", "办公", "剪辑", "代码", "复制", "粘贴"),
            if (landscape) landscapeOffice else landscapeOffice.mapIndexed { idx, c ->
                c.copy(x = 0.14f + (idx % 4) * 0.24f, y = 0.74f + (idx / 4) * 0.10f, width = 0.20f, height = 0.075f).fitted()
            }),
    )

    fun presets(landscape: Boolean): List<Pair<String, List<GameControl>>> =
        presetCatalog(landscape).map { it.name to it.controls }

    fun searchPresets(landscape: Boolean, query: String): List<GamePreset> {
        val needle = query.trim().lowercase()
        val catalog = presetCatalog(landscape)
        if (needle.isEmpty()) return catalog
        return catalog.filter { preset ->
            preset.name.lowercase().contains(needle) ||
                preset.category.lowercase().contains(needle) ||
                preset.tags.any { it.lowercase().contains(needle) }
        }
    }

    fun validateCustomMacro(name: String, steps: List<MacroStep>): GameBinding.Macro? {
        val clean = name.trim()
        if (clean.isEmpty() || clean.length > 16 || steps.size !in 1..MAX_MACRO_STEPS) return null
        if (!steps.all(::validStep)) return null
        return GameBinding.Macro(clean, steps.toList())
    }

    private fun key(id: String, code: String, x: Float, y: Float, width: Float, height: Float, alpha: Float = 1f) =
        GameControl(id, GameBinding.Key(code), x, y, width, height, alpha = alpha)

    private fun validStep(step: MacroStep): Boolean =
        step.delayMs in 0..2000 && if (step.isMouse) step.mouseButton in mouseLabels else step.code in keyLabels

    private fun valid(controls: List<GameControl>): Boolean {
        if (controls.size > MAX_CONTROLS || controls.count { it.binding == GameBinding.Wasd } > 1) return false
        val ids = HashSet<String>(controls.size)
        return controls.all { control ->
            controlId.matches(control.id) && ids.add(control.id) &&
                control.width in MIN_SIZE..MAX_SIZE && control.height in MIN_SIZE..MAX_SIZE &&
                control.x in (control.width / 2)..(1 - control.width / 2) &&
                control.y in (control.height / 2)..(1 - control.height / 2) &&
                control.alpha in MIN_ALPHA..1f &&
                when (val binding = control.binding) {
                    is GameBinding.Key -> binding.code in keyLabels
                    is GameBinding.Mouse -> binding.button in mouseLabels
                    GameBinding.Wasd -> true
                    is GameBinding.Macro -> binding.name.isNotBlank() && binding.name.length <= 16 &&
                        binding.steps.size in 1..MAX_MACRO_STEPS && binding.steps.all(::validStep)
                }
        }
    }

    fun encode(controls: List<GameControl>): String {
        require(valid(controls)) { "游戏键布局无效" }
        val entries = JSONArray()
        for (control in controls) {
            val entry = JSONObject().put("id", control.id)
                .put("x", control.x.toDouble()).put("y", control.y.toDouble())
                .put("width", control.width.toDouble()).put("height", control.height.toDouble())
            if (control.alpha < 0.999f) entry.put("alpha", control.alpha.toDouble())
            if (control.floating && control.binding == GameBinding.Wasd) entry.put("floating", true)
            when (val binding = control.binding) {
                is GameBinding.Key -> entry.put("kind", "key").put("code", binding.code)
                is GameBinding.Mouse -> entry.put("kind", "mouse").put("button", binding.button)
                GameBinding.Wasd -> entry.put("kind", "wasd")
                is GameBinding.Macro -> {
                    val arr = JSONArray()
                    for (step in binding.steps) {
                        val s = JSONObject().put("delayMs", step.delayMs)
                        if (step.isMouse) s.put("mouse", step.mouseButton) else s.put("code", step.code)
                        arr.put(s)
                    }
                    entry.put("kind", "macro").put("name", binding.name).put("steps", arr)
                }
            }
            entries.put(entry)
        }
        return JSONObject().put("version", VERSION).put("controls", entries).toString()
    }

    fun decode(value: String?): List<GameControl>? {
        if (value.isNullOrBlank() || value.length > MAX_ENCODED_LENGTH) return null
        if ('\u0000' in value || value.count { it == '{' || it == '[' } > MAX_CONTROLS * (MAX_MACRO_STEPS + 2) + 4) return null
        return try {
            val reader = JSONTokener(value)
            val root = reader.nextValue() as? JSONObject ?: return null
            if (reader.nextClean() != '\u0000' || root.opt("version") != VERSION) return null
            val entries = root.optJSONArray("controls") ?: return null
            if (entries.length() > MAX_CONTROLS) return null
            val controls = ArrayList<GameControl>(entries.length())
            for (index in 0 until entries.length()) {
                controls.add(decodeControl(entries.getJSONObject(index)) ?: return null)
            }
            controls.takeIf(::valid)
        } catch (_: JSONException) {
            null
        }
    }

    private fun decodeControl(entry: JSONObject): GameControl? {
        val id = entry.opt("id") as? String ?: return null
        val binding = when (entry.opt("kind")) {
            "key" -> GameBinding.Key(entry.opt("code") as? String ?: return null)
            "mouse" -> GameBinding.Mouse(entry.opt("button") as? Int ?: return null)
            "wasd" -> GameBinding.Wasd
            "macro" -> {
                val name = (entry.opt("name") as? String)?.trim().takeIf { !it.isNullOrEmpty() } ?: return null
                val rawSteps = entry.optJSONArray("steps") ?: return null
                if (rawSteps.length() !in 1..MAX_MACRO_STEPS) return null
                val steps = ArrayList<MacroStep>(rawSteps.length())
                for (i in 0 until rawSteps.length()) {
                    val obj = rawSteps.optJSONObject(i) ?: return null
                    val delay = (obj.opt("delayMs") as? Number)?.toInt() ?: 40
                    if (obj.has("mouse")) {
                        val btn = (obj.opt("mouse") as? Number)?.toInt() ?: return null
                        steps.add(MacroStep("", delay, isMouse = true, mouseButton = btn))
                    } else {
                        val code = obj.opt("code") as? String ?: return null
                        steps.add(MacroStep(code, delay))
                    }
                }
                GameBinding.Macro(name, steps)
            }
            else -> return null
        }
        val alpha = (entry.opt("alpha") as? Number)?.toFloat() ?: 1f
        val floating = entry.optBoolean("floating", false)
        return GameControl(
            id, binding,
            (entry.opt("x") as? Number)?.toFloat() ?: return null,
            (entry.opt("y") as? Number)?.toFloat() ?: return null,
            (entry.opt("width") as? Number)?.toFloat() ?: return null,
            (entry.opt("height") as? Number)?.toFloat() ?: return null,
            alpha = alpha,
            floating = floating,
        )
    }
}
