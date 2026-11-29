package app.ownremote.client

import org.json.JSONObject

internal enum class CursorShape(val wireName: String) {
    ARROW("arrow"), IBEAM("ibeam"), HAND("hand"), WAIT("wait"), CROSSHAIR("crosshair"),
    SIZE_NS("size-ns"), SIZE_EW("size-ew"), SIZE_NESW("size-nesw"), SIZE_NWSE("size-nwse"),
    FORBIDDEN("forbidden"), MOVE("move");

    companion object {
        private val byName = entries.associateBy { it.wireName }

        fun fromWire(value: Any?): CursorShape? = byName[value as? String]
    }
}

internal data class RemoteCursorPosition(
    val x: Float,
    val y: Float,
    val shape: CursorShape,
    val bitmapId: String? = null,
)

internal data class CursorBitmapPacket(
    val epoch: Long,
    val id: String,
    val width: Int,
    val height: Int,
    val hotspotX: Int,
    val hotspotY: Int,
    val pngBase64: String,
) {
    companion object {
        const val maxBytes = 28_000
        const val maxDimension = 64
        const val maxCachedBitmaps = 32
        private const val maxBase64Length = 24_576
        private val idPattern = Regex("^[0-9a-f]{16}$")
        private val base64Pattern = Regex("^[A-Za-z0-9+/]+={0,2}$")

        fun parse(message: JSONObject): CursorBitmapPacket? {
            if (message.opt("type") != "cursor-bitmap" || message.opt("v") != 1) return null
            val epoch = cursorCounter(message.opt("epoch")) ?: return null
            val id = (message.opt("id") as? String)?.takeIf { idPattern.matches(it) } ?: return null
            val width = (message.opt("width") as? Int)?.takeIf { it in 1..maxDimension } ?: return null
            val height = (message.opt("height") as? Int)?.takeIf { it in 1..maxDimension } ?: return null
            val hotspotX = (message.opt("hotspotX") as? Int)?.takeIf { it in 0 until width } ?: return null
            val hotspotY = (message.opt("hotspotY") as? Int)?.takeIf { it in 0 until height } ?: return null
            val png = (message.opt("png") as? String)?.takeIf {
                it.length in 24..maxBase64Length && it.startsWith("iVBORw0KGgo") && base64Pattern.matches(it)
            } ?: return null
            return CursorBitmapPacket(epoch, id, width, height, hotspotX, hotspotY, png)
        }
    }
}

internal data class CursorState(val display: String, val epoch: Long, val enabled: Boolean) {
    companion object {
        fun parse(message: JSONObject): CursorState? {
            if (message.opt("type") != "cursor-state" || message.opt("v") != 1) return null
            val display = (message.opt("display") as? String)?.takeIf { it.isNotBlank() && it.length <= 64 } ?: return null
            val epoch = cursorCounter(message.opt("epoch")) ?: return null
            val enabled = message.opt("enabled") as? Boolean ?: return null
            return CursorState(display, epoch, enabled)
        }
    }
}

internal data class CursorDatagram(
    val epoch: Long,
    val sequence: Long,
    val position: RemoteCursorPosition?,
    val offScreen: Boolean = false,
    val hintShape: CursorShape = CursorShape.ARROW,
    val hintBitmapId: String? = null,
) {
    companion object {
        const val maxBytes = 280
        private val bitmapIdPattern = Regex("^[0-9a-f]{16}$")

        fun parse(message: JSONObject): CursorDatagram? {
            if (message.opt("type") != "cursor-position" || message.opt("v") != 1) return null
            val epoch = cursorCounter(message.opt("epoch")) ?: return null
            val sequence = cursorCounter(message.opt("seq")) ?: return null
            val visible = message.opt("visible") as? Boolean ?: return null
            val rawBitmapId = if (message.has("bitmapId") && !message.isNull("bitmapId")) message.opt("bitmapId") else null
            val bitmapId = if (rawBitmapId == null) null else {
                (rawBitmapId as? String)?.takeIf { bitmapIdPattern.matches(it) } ?: return null
            }
            if (!visible) {
                val offScreen = message.opt("offScreen") == true
                val shape = CursorShape.fromWire(message.opt("shape")) ?: CursorShape.ARROW
                return CursorDatagram(epoch, sequence, null, offScreen, shape, if (offScreen) bitmapId else null)
            }
            val x = normalizedCoordinate(message.opt("x")) ?: return null
            val y = normalizedCoordinate(message.opt("y")) ?: return null
            val shape = CursorShape.fromWire(message.opt("shape")) ?: CursorShape.ARROW
            return CursorDatagram(epoch, sequence, RemoteCursorPosition(x, y, shape, bitmapId))
        }

        private fun normalizedCoordinate(value: Any?): Float? = (value as? Number)?.toDouble()
            ?.takeIf { it in 0.0..1.0 }?.toFloat()
    }
}

internal class CursorReceiveState {
    companion object {
        const val freshnessMillis = 2_250L
    }

    var active = false
        private set
    private var epoch = 0L
    private var sequence = 0L
    private var early: CursorDatagram? = null
    private var earlyAt = 0L

    fun enableOrDisable(state: CursorState, display: String): Boolean {
        if (state.display != display || state.epoch < epoch || state.enabled && state.epoch == epoch) return false
        epoch = state.epoch
        active = state.enabled
        sequence = 0L
        if (early?.epoch?.let { it < epoch || !active && it == epoch } == true) early = null
        return true
    }

    fun takeEarly(now: Long): CursorDatagram? {
        val sample = early?.takeIf { active && it.epoch == epoch } ?: return null
        early = null
        return sample.takeIf { now - earlyAt in 0 until freshnessMillis && accept(it, now) }
    }

    fun accept(sample: CursorDatagram, now: Long): Boolean {
        if (sample.epoch > epoch) {
            val previous = early
            // Hold one sample for the next reliable enable, preferring the nearest future epoch.
            if (previous == null || now - earlyAt >= freshnessMillis || sample.epoch < previous.epoch ||
                sample.epoch == previous.epoch && sample.sequence > previous.sequence) {
                early = sample
                earlyAt = now
            }
            return false
        }
        if (!active || sample.epoch != epoch || sample.sequence <= sequence) return false
        sequence = sample.sequence
        return true
    }

    fun acceptBitmap(packet: CursorBitmapPacket): Boolean = active && packet.epoch == epoch

    fun reset() {
        active = false
        sequence = 0
        early = null
    }
}

internal class CursorPredictor {
    companion object {
        const val ttlMillis = 200L
        const val settleMillis = 64L
        const val convergenceEpsilon = 0.002f
    }

    private var cursorEnabled = false
    private var explicitlyHidden = false
    private var hostPosition: RemoteCursorPosition? = null
    private var lastShape = CursorShape.ARROW
    private var lastBitmapId: String? = null
    private var touchpadPosition: Pair<Float, Float>? = null
    private var predictedX = 0f
    private var predictedY = 0f
    private var predictedUntil = Long.MIN_VALUE
    private var hasPrediction = false

    fun setEnabled(enabled: Boolean) {
        cursorEnabled = enabled
        explicitlyHidden = false
        if (!enabled) reset()
    }

    fun onHostPosition(position: RemoteCursorPosition?, nowMillis: Long) {
        hostPosition = position
        if (position == null) {
            explicitlyHidden = true
            clearPrediction()
            return
        }
        explicitlyHidden = false
        lastShape = position.shape
        lastBitmapId = position.bitmapId
        if (hasPrediction &&
            kotlin.math.abs(position.x - predictedX) < convergenceEpsilon &&
            kotlin.math.abs(position.y - predictedY) < convergenceEpsilon) {
            clearPrediction()
        }
    }

    fun onHostOffScreen(shape: CursorShape = lastShape, bitmapId: String? = lastBitmapId) {
        hostPosition = null
        explicitlyHidden = false
        lastShape = shape
        if (bitmapId != null) lastBitmapId = bitmapId
        hasPrediction = false
        predictedUntil = Long.MIN_VALUE
    }

    fun predictAbsolute(x: Float, y: Float, nowMillis: Long): Boolean {
        if (hostPosition == null || !x.isFinite() || !y.isFinite() || x !in 0f..1f || y !in 0f..1f) return false
        touchpadPosition = null
        predictedX = x
        predictedY = y
        predictedUntil = nowMillis + ttlMillis
        hasPrediction = true
        return true
    }

    fun setTouchpadPosition(x: Float, y: Float): Boolean {
        if (hostPosition == null && !(cursorEnabled && !explicitlyHidden)) return false
        clearPrediction()
        touchpadPosition = x to y
        return true
    }

    fun displayPosition(canPredict: Boolean, nowMillis: Long): RemoteCursorPosition? {
        val host = hostPosition
        if (host == null) {
            if (canPredict && cursorEnabled && !explicitlyHidden) {
                touchpadPosition?.let { return RemoteCursorPosition(it.first, it.second, lastShape, lastBitmapId) }
            }
            return null
        }
        if (hasPrediction && nowMillis >= predictedUntil + settleMillis) clearPrediction()
        if (!canPredict) return host
        // Touchpad movement renders and sends the same absolute target. Keep the host's icon.
        touchpadPosition?.let { return host.copy(x = it.first, y = it.second) }
        if (!hasPrediction) return host
        val settled = ((nowMillis - predictedUntil).toFloat() / settleMillis).coerceIn(0f, 1f)
        return host.copy(x = predictedX + (host.x - predictedX) * settled,
            y = predictedY + (host.y - predictedY) * settled)
    }

    fun remainingMillis(nowMillis: Long): Long? =
        when {
            !hasPrediction -> null
            nowMillis < predictedUntil -> predictedUntil - nowMillis
            nowMillis < predictedUntil + settleMillis -> minOf(16L, predictedUntil + settleMillis - nowMillis)
            else -> null
        }

    fun clearPrediction() {
        hasPrediction = false
        predictedUntil = Long.MIN_VALUE
        touchpadPosition = null
    }

    fun reset() {
        hostPosition = null
        explicitlyHidden = false
        lastShape = CursorShape.ARROW
        lastBitmapId = null
        clearPrediction()
    }
}

private fun cursorCounter(value: Any?): Long? = when (value) {
    is Int -> value.toLong()
    is Long -> value
    else -> null
}?.takeIf { it in 1L..0xffff_ffffL }
