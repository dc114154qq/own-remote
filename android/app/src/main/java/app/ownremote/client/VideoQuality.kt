package app.ownremote.client

import org.json.JSONObject

internal enum class VideoQualityPreset(val wireName: String, val label: String) {
    FAST("fast", "省流"),
    GENERAL("general", "高清"),
    HD("hd", "超清"),
    BLURAY("bluray", "原画");

    companion object {
        fun fromWire(key: String) = entries.firstOrNull { it.wireName == key }
    }
}

internal data class VideoQuality(
    val width: Int = 0,
    val height: Int = 0,
    val fps: Int = 0,
    val bitrateKbps: Int = 0,
    val chroma444: Boolean = false,
    val hdr: Boolean = false,
    val customBitrateKbps: Int = 0,
    val useCustomBitrate: Boolean = false,
    val preset: VideoQualityPreset? = null,
) {
    init {
        require(resolutions.contains(width to height))
        require(fps in frameRates && bitrateKbps in bitrates)
        require(customBitrateKbps == 0 || CustomBitrateScale.validKbps(customBitrateKbps))
        require(!useCustomBitrate || customBitrateKbps > 0)
        require(preset == null || bitrateKbps == 0)
    }

    val activeBitrateKbps: Int get() = if (useCustomBitrate) customBitrateKbps else bitrateKbps
    val activePreset: VideoQualityPreset? get() = preset.takeUnless { useCustomBitrate }

    fun forHost(maxCustomBitrateKbps: Int?): VideoQuality = when {
        !useCustomBitrate -> this
        maxCustomBitrateKbps == null -> copy(useCustomBitrate = false)
        else -> copy(customBitrateKbps = customBitrateKbps.coerceAtMost(maxCustomBitrateKbps))
    }

    fun summary(): String {
        if (height == 0 && fps == 0 && activeBitrateKbps == 0 && activePreset == null && !chroma444 && !hdr) return "自动"
        val resolution = if (height == 0) "自动分辨率" else "${height}p"
        val frames = if (fps == 0) "自动帧率" else "$fps fps"
        val bitrate = activePreset?.label ?: if (activeBitrateKbps == 0) "自动码率" else "${activeBitrateKbps / 1000} Mbps"
        val extras = listOfNotNull(if (chroma444) "4:4:4" else null, if (hdr) "HDR" else null)
        return (listOf(resolution, frames, bitrate) + extras).joinToString(" · ")
    }

    fun encodePreference(): String {
        val encoding = "$height/$fps/$bitrateKbps/${if (chroma444) 1 else 0}/${if (hdr) 1 else 0}"
        if (customBitrateKbps == 0 && preset == null) return encoding
        val modes = "$encoding/$customBitrateKbps/${if (useCustomBitrate) 1 else 0}"
        return preset?.let { "$modes/${it.wireName}" } ?: modes
    }

    fun encodingLimits(): JSONObject =
        JSONObject().put("width", width).put("height", height).put("fps", fps).put("bitrateKbps", activeBitrateKbps)
            .apply { activePreset?.let { put("preset", it.wireName) } }

    fun startupRequest(allowHdr: Boolean = false): JSONObject? =
        if (allowHdr && hdr) encodingLimits().put("hdr", true)
        else if (height != 0 || fps != 0 || activeBitrateKbps != 0 || activePreset != null) encodingLimits()
        else null

    fun matchesStartupLimits(applied: JSONObject?, allowHdr: Boolean = false): Boolean =
        applied != null && startupRequest(allowHdr) != null &&
        applied.opt("width") == width && applied.opt("height") == height && applied.opt("fps") == fps &&
        applied.opt("bitrateKbps") == activeBitrateKbps && applied.opt("preset") == activePreset?.wireName &&
        (applied.opt("chroma444") == null || applied.opt("chroma444") == false) &&
        (if (allowHdr && hdr) applied.opt("hdr") == true else applied.opt("hdr") == null || applied.opt("hdr") == false)

    companion object {
        val resolutions = listOf(0 to 0, 1280 to 720, 1920 to 1080, 2560 to 1440, 3840 to 2160)
        val frameRates = listOf(0, 30, 60, 90, 120, 144)
        val bitrates = listOf(0, 2000, 4000, 6000, 8000, 12000, 16000, 25000, 35000, 50000, 75000, 100000)

        fun decodePreference(value: String?): VideoQuality? {
            val parts = value?.split('/', limit = 9) ?: return null
            if (parts.size !in listOf(3, 5, 7, 8)) return null
            val target = parts[0].toIntOrNull() ?: return null
            val fps = parts[1].toIntOrNull() ?: return null
            val bitrate = parts[2].toIntOrNull() ?: return null
            val (width, height) = resolutions.firstOrNull { it.second == target } ?: return null
            if (fps !in frameRates || bitrate !in bitrates) return null
            val chroma444 = parts.getOrNull(3) == "1"
            val hdr = parts.getOrNull(4) == "1"
            if (parts.size < 7) return VideoQuality(width, height, fps, bitrate, chroma444, hdr)
            val custom = parts[5].toIntOrNull()?.takeIf { it == 0 || CustomBitrateScale.validKbps(it) } ?: return null
            if (parts[6] != "0" && parts[6] != "1") return null
            val customActive = parts[6] == "1"
            if (customActive && custom == 0) return null
            val preset = if (parts.size == 8) VideoQualityPreset.fromWire(parts[7]) ?: return null else null
            if (preset != null && bitrate != 0) return null
            return VideoQuality(width, height, fps, bitrate, chroma444, hdr, custom, customActive, preset)
        }
    }
}

internal object CustomBitrateScale {
    const val initialKbps = 30_000
    private val progressStops = intArrayOf(0, 19, 35, 45, 49, 50)
    private val mbpsStops = intArrayOf(1, 20, 100, 200, 400, 500)

    fun validKbps(kbps: Int): Boolean = kbps in 1_000..500_000 && kbps % 1_000 == 0

    fun progress(kbps: Int): Int = interpolate(kbps / 1_000, mbpsStops, progressStops)

    fun bitrate(progress: Int, maxKbps: Int): Int =
        (interpolate(progress, progressStops, mbpsStops) * 1_000).coerceAtMost(maxKbps)

    private fun interpolate(value: Int, from: IntArray, to: IntArray): Int {
        val input = value.coerceIn(from.first(), from.last())
        val end = (1..from.lastIndex).first { input <= from[it] }
        val start = end - 1
        val span = from[end] - from[start]
        return to[start] + ((input - from[start]) * (to[end] - to[start]) + span - 1) / span
    }
}

// Select a decoder-supported size at the requested rate, including auto resolution.
internal fun nativeVideoHeight(
    quality: VideoQuality,
    hevc: Boolean,
    supported: (Int, Int, Int) -> Boolean,
): Int? {
    val fps = quality.fps.takeIf { it > 0 } ?: 60
    val limit = quality.height.takeIf { it > 0 } ?: 2160
    return VideoQuality.resolutions.asReversed().firstOrNull { (width, height) ->
        height in 720..limit && !(height == 2160 && fps > (if (hevc) 120 else 60)) &&
            supported(width, height, fps)
    }?.second
}
