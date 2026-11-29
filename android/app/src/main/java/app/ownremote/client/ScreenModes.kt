package app.ownremote.client

import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.ln

internal data class ScreenResolution(val width: Int, val height: Int) {
    fun matchesFrame(frameWidth: Int, frameHeight: Int): Boolean {
        if (frameWidth <= 0 || frameHeight <= 0) return false
        // Windows allows 2.5% aspect tolerance for capture. An encoded frame
        // can also be scaled and rounded to even dimensions.
        val expected = frameHeight.toLong() * width
        val difference = abs(frameWidth.toLong() * height - expected)
        return difference <= maxOf(expected / 40, 2L * (width + height))
    }
}

internal data class ScreenModeCatalog(
    val display: String,
    val current: ScreenResolution,
    val original: ScreenResolution?,
    val modes: List<ScreenResolution>,
) {
    fun bestAdaptiveMode(targetWidth: Int, targetHeight: Int): ScreenResolution? {
        if (modes.isEmpty() || targetWidth <= 0 || targetHeight <= 0) return null
        val targetAspect = targetWidth.toDouble() / targetHeight.toDouble()
        val targetPixels = targetWidth.toDouble() * targetHeight.toDouble()
        val minPreferredWidth = minOf(targetWidth, 1280)
        return modes.minByOrNull { mode ->
            val aspectDiff = abs(ln((mode.width.toDouble() / mode.height.toDouble()) / targetAspect))
            val scaleDiff = abs(ln((mode.width.toDouble() * mode.height.toDouble()) / targetPixels))
            val lowResPenalty = if (mode.width < minPreferredWidth) 0.12 else 0.0
            aspectDiff * 4.0 + scaleDiff * 0.28 + lowResPenalty
        }
    }
}

internal enum class ScreenModePhase { WAITING_FOR_HOST, WAITING_FOR_FRAME, COMPLETE, REJECTED, UNCONFIRMED }
internal data class ScreenModeUpdate(val phase: ScreenModePhase, val resolution: ScreenResolution? = null)

internal class ScreenModes {
    private data class Change(
        val display: String,
        val previous: ScreenResolution,
        val target: ScreenResolution,
        val request: String,
        var observed: ScreenResolution? = null,
        var accepted: Boolean = false,
    )

    var catalog: ScreenModeCatalog? = null
        private set
    private var pending: Change? = null
    private var uncertain = false
    val blocksInput: Boolean get() = pending != null || uncertain
    val changing: Boolean get() = pending != null

    fun start(choice: ScreenResolution, display: String, send: (JSONObject) -> Boolean): Boolean {
        val known = catalog ?: return false
        if (blocksInput || known.display != display || choice == known.current || choice !in known.modes) return false
        val request = randomId(16)
        val packet = JSONObject().put("type", "screen-mode-set").put("display", display).put("request", request)
            .put("width", choice.width).put("height", choice.height)
        if (!send(packet)) return false
        pending = Change(display, known.current, choice, request)
        return true
    }

    fun catalogReceived(message: JSONObject, size: Int, currentDisplay: String): Boolean {
        if (size !in 1..maxScreenModeMessage || message.opt("type") != "screen-mode-list" || message.length() != 5) return false
        val display = message.opt("display") as? String ?: return false
        val modes = message.optJSONArray("modes") ?: return false
        if (display.isEmpty()) {
            if (modes.length() != 0 || message.opt("current") !== JSONObject.NULL || message.opt("original") !== JSONObject.NULL) return false
            catalog = null
            return true
        }
        if (!displayId.matches(display) || display != currentDisplay || modes.length() !in 1..maxScreenModes) return false
        val current = resolution(message.opt("current")) ?: return false
        val original = when (val value = message.opt("original")) {
            JSONObject.NULL -> null
            else -> resolution(value) ?: return false
        }
        val choices = LinkedHashSet<ScreenResolution>()
        for (i in 0 until modes.length()) {
            if (!choices.add(resolution(modes.opt(i)) ?: return false)) return false
        }
        val change = pending
        if (change != null && change.display == display) {
            if (change.accepted && current != change.target) return false
            change.observed = current
        }
        catalog = ScreenModeCatalog(display, current, original, choices.toList())
        return true
    }

    fun resultReceived(message: JSONObject, size: Int, currentDisplay: String): ScreenModeUpdate? {
        val change = pending ?: return null
        if (size !in 1..maxScreenModeMessage || change.accepted || message.opt("type") != "screen-mode-result" ||
            message.length() != 4 || message.opt("display") != change.display || change.display != currentDisplay ||
            message.opt("request") != change.request
        ) return null
        return when (message.opt("ok")) {
            true -> {
                if (change.observed != change.target || catalog?.current != change.target) return null
                change.accepted = true
                ScreenModeUpdate(ScreenModePhase.WAITING_FOR_FRAME, change.target)
            }
            false -> {
                if (change.observed?.let { it != change.previous } == true) return interrupt()
                pending = null
                ScreenModeUpdate(ScreenModePhase.REJECTED)
            }
            else -> null
        }
    }

    fun frameReceived(width: Int, height: Int): ScreenModeUpdate? {
        val change = pending ?: return null
        if (!change.accepted || !change.target.matchesFrame(width, height)) return null
        pending = null
        return ScreenModeUpdate(ScreenModePhase.COMPLETE, change.target)
    }

    fun clearCatalog() { catalog = null }

    fun interrupt(): ScreenModeUpdate? {
        if (pending == null) return null
        pending = null
        catalog = null
        uncertain = true
        return ScreenModeUpdate(ScreenModePhase.UNCONFIRMED)
    }

    companion object {
        private val displayId = Regex("^-?[0-9]{1,16}$")
        private const val maxScreenModeMessage = 4096
        private const val maxScreenModes = 32

        private fun resolution(value: Any?): ScreenResolution? {
            if (value !is JSONObject || value.length() != 2) return null
            val width = value.opt("width") as? Int ?: return null
            val height = value.opt("height") as? Int ?: return null
            if (minOf(width, height) !in 480..4320 || maxOf(width, height) !in 640..7680) return null
            return ScreenResolution(width, height)
        }
    }
}
