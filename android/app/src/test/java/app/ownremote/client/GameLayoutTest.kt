package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class GameLayoutTest {
    private val q = GameLayout.defaults(landscape = true).first { it.id == "q" }

    @Test
    fun orientationPresetsRetainTheExistingControls() {
        val portrait = GameLayout.defaults(landscape = false)
        val landscape = GameLayout.defaults(landscape = true)
        val expected = listOf(
            GameBinding.Key("Escape"), GameBinding.Key("Tab"), GameBinding.Key("ShiftLeft"),
            GameBinding.Key("ControlLeft"), GameBinding.Wasd, GameBinding.Key("KeyQ"),
            GameBinding.Key("KeyE"), GameBinding.Key("KeyR"), GameBinding.Key("KeyF"),
            GameBinding.Mouse(0), GameBinding.Mouse(2), GameBinding.Key("Space"),
        )

        assertNotEquals(portrait, landscape)
        assertEquals(landscape.map(GameControl::id), portrait.map(GameControl::id))
        for (preset in listOf(portrait, landscape)) {
            assertEquals(expected, preset.map(GameControl::binding))
            assertEquals(preset, GameLayout.decode(GameLayout.encode(preset)))
        }
    }

    @Test
    fun layoutRoundTripPreservesOrderAndBindingChoices() {
        val controls = listOf(
            q.copy(binding = GameBinding.Key("F24"), x = .25f, width = .125f),
            q.copy(id = "middle", binding = GameBinding.Mouse(1)),
            q.copy(id = "second-q"),
            q.copy(id = "third-q"),
        )

        assertEquals(controls, GameLayout.decode(GameLayout.encode(controls)))
        assertEquals(emptyList<GameControl>(), GameLayout.decode(GameLayout.encode(emptyList())))
        val full = List(GameLayout.MAX_CONTROLS) { q.copy(id = "q-$it") }
        assertEquals(full, GameLayout.decode(GameLayout.encode(full)))
    }

    @Test
    fun controlsFitWithinTheOverlayWhenMovedOrResized() {
        val control = q.copy(x = -.25f, y = 1.1f, width = .8f, height = .001f)
        val resized = control.fitted()

        assertEquals(GameLayout.MAX_SIZE, resized.width)
        assertEquals(GameLayout.MIN_SIZE, resized.height)
        assertEquals(resized.width / 2, resized.x)
        assertEquals(1 - resized.height / 2, resized.y)
        assertEquals(resized, resized.fitted())
        assertEquals(listOf(resized), GameLayout.decode(GameLayout.encode(listOf(resized))))
    }

    @Test
    fun refusesUnsafeOrUnusableLayouts() {
        val invalid = listOf(
            listOf(q.copy(id = "../q")),
            listOf(q, q),
            listOf(q.copy(binding = GameBinding.Wasd), q.copy(id = "second-pad", binding = GameBinding.Wasd)),
            listOf(q.copy(binding = GameBinding.Key("Unsupported"))),
            listOf(q.copy(binding = GameBinding.Mouse(3))),
            listOf(q.copy(x = 0f)),
            listOf(q.copy(y = Float.NaN)),
            listOf(q.copy(width = Float.POSITIVE_INFINITY)),
            List(GameLayout.MAX_CONTROLS + 1) { q.copy(id = "q-$it") },
        )

        for (controls in invalid) {
            assertThrows(IllegalArgumentException::class.java) { GameLayout.encode(controls) }
        }
    }

    @Test
    fun corruptOrUnsupportedSavedLayoutsFallBack() {
        val encoded = GameLayout.encode(listOf(q))
        val invalid = listOf(
            null,
            "",
            "{",
            "[1]",
            "{\"version\":1}",
            "{\"version\":1,\"controls\":[[]]}",
            encoded.replace("\"version\":1", "\"version\":2"),
            encoded.replace("\"version\":1", "\"version\":\"1\""),
            encoded.replace("\"KeyQ\"", "\"Unsupported\""),
            encoded.replace("\"q\"", "9"),
            encoded.replace("\"width\":${q.width.toDouble()}", "\"width\":0"),
            encoded + "{}",
            encoded + "\u0000",
            "[".repeat(3_000) + "]".repeat(3_000),
            encoded + " ".repeat(GameLayout.MAX_ENCODED_LENGTH),
        )

        for (layout in invalid) assertNull(GameLayout.decode(layout))
    }

    @Test
    fun searchablePresetCatalogAndCustomMacrosRoundTripCleanly() {
        val landscapeCatalog = GameLayout.presetCatalog(landscape = true)
        val portraitCatalog = GameLayout.presetCatalog(landscape = false)
        assertEquals(6, landscapeCatalog.size)
        assertEquals(6, portraitCatalog.size)
        for (preset in landscapeCatalog + portraitCatalog) {
            assertEquals(preset.controls, GameLayout.decode(GameLayout.encode(preset.controls)))
        }
        assertEquals(1, GameLayout.searchPresets(true, "原神").size)
        assertEquals("MMORPG / 动作网游方案", GameLayout.searchPresets(true, "原神").first().name)
        assertEquals(1, GameLayout.searchPresets(true, "rts").size)
        assertEquals(6, GameLayout.searchPresets(true, "   ").size)
        assertEquals(0, GameLayout.searchPresets(true, "不存在的游戏类型xyz").size)

        val macro = GameLayout.validateCustomMacro(
            "一键连招",
            listOf(MacroStep("KeyQ", 20), MacroStep("KeyE", 45), MacroStep("", 60, isMouse = true, mouseButton = 0)),
        )
        assertNotEquals(null, macro)
        val control = GameControl("combo-1", macro!!, 0.5f, 0.5f, 0.12f, 0.12f).fitted()
        assertEquals(listOf(control), GameLayout.decode(GameLayout.encode(listOf(control))))
        assertNull(GameLayout.validateCustomMacro("   ", listOf(MacroStep("KeyQ", 20))))
        assertNull(GameLayout.validateCustomMacro("空宏", emptyList()))
        assertNull(GameLayout.validateCustomMacro("无效键", listOf(MacroStep("BadKey", 20))))
    }
}
