package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import java.util.PriorityQueue
import kotlin.math.roundToInt

internal data class InkPoint(val x: Float, val y: Float)

internal class ViewingInk(
    private val requestId: () -> String,
    private val send: (JSONObject) -> Boolean,
) {
    private data class Request(val id: String, val display: String, val expires: Long) {
        var helloSent = false
        var helloAttempts = 0
        var nextHello = 0L
        var epoch: String? = null
        var sequence = 0
        var nextSend = 0L
        var pending: List<InkPoint>? = null
    }

    private var request: Request? = null

    fun start(display: String, now: Long) {
        stop()
        request = Request(requestId(), display, now + handshakeTimeout)
    }

    fun update(points: List<InkPoint>) {
        // The view and sender share the main looper; sample the current stroke at send time.
        request?.pending = points
    }

    fun flush(now: Long): Long? {
        val state = request ?: return null
        val epoch = state.epoch
        if (epoch == null) {
            if (now >= state.expires) {
                stop()
                return null
            }
            if (state.helloAttempts < maxHelloAttempts && now >= state.nextHello) {
                val sent = send(envelope("view-ink-hello").put("request", state.id))
                state.helloSent = state.helloSent || sent
                state.helloAttempts++
                state.nextHello = now + helloInterval
            }
            return if (state.helloAttempts < maxHelloAttempts) minOf(state.nextHello, state.expires) - now
                else state.expires - now
        }

        val points = state.pending ?: return null
        if (state.sequence == Int.MAX_VALUE) {
            stop()
            return null
        }
        if (now < state.nextSend) return state.nextSend - now
        val packet = envelope("view-ink").put("epoch", epoch).put("display", state.display)
            .put("seq", state.sequence + 1).put("points", quantizedInk(points))
        state.nextSend = now + interval
        if (!send(packet)) return interval
        state.sequence++
        state.pending = null
        return null
    }

    fun receiveReady(message: JSONObject, display: String, now: Long): Boolean {
        val state = request ?: return false
        val epoch = (message.opt("epoch") as? String)?.takeIf(token::matches) ?: return false
        if (message.opt("v") != 1 || message.opt("request") != state.id || message.opt("display") != state.display ||
            display != state.display || !state.helloSent || state.epoch != null || now >= state.expires) return false
        state.epoch = epoch
        return true
    }

    fun receiveStop(message: JSONObject): Boolean {
        val state = request ?: return false
        if (message.opt("v") != 1 || message.opt("request") != state.id || !state.helloSent) return false
        request = null
        return true
    }

    fun stop() {
        val state = request ?: return
        request = null
        if (state.helloSent) send(envelope("view-ink-end").put("request", state.id))
    }

    private companion object {
        const val interval = 125L
        const val helloInterval = 800L
        const val maxHelloAttempts = 3
        const val handshakeTimeout = 5_000L
        val token = Regex("[0-9a-f]{32}")
        fun envelope(type: String) = JSONObject().put("type", type).put("v", 1)
    }
}

private const val inkCoordinateLimit = 4095
private const val inkPointLimit = 128

private data class InkCoordinate(val x: Int, val y: Int)
private data class InkSection(val start: Int, val end: Int, val split: Int, val deviation: Double)

internal fun quantizedInk(points: List<InkPoint>): JSONArray {
    val quantized = ArrayList<InkCoordinate>(points.size)
    for (point in points) {
        if (!point.x.isFinite() || !point.y.isFinite()) continue
        val next = InkCoordinate(
            (point.x.coerceIn(0f, 1f) * inkCoordinateLimit).roundToInt(),
            (point.y.coerceIn(0f, 1f) * inkCoordinateLimit).roundToInt(),
        )
        if (next != quantized.lastOrNull()) quantized.add(next)
    }
    val sampled = if (quantized.size <= inkPointLimit) quantized else simplifyInk(quantized)
    return JSONArray().apply { sampled.forEach { put(JSONArray().put(it.x).put(it.y)) } }
}

private fun simplifyInk(points: List<InkCoordinate>): List<InkCoordinate> {
    val kept = sortedSetOf(0, points.lastIndex)
    val sections = PriorityQueue(compareByDescending<InkSection> { it.deviation }.thenBy { it.start })
    fun addSection(start: Int, end: Int) {
        val first = points[start]
        val last = points[end]
        val dx = last.x - first.x
        val dy = last.y - first.y
        val length = dx * dx + dy * dy
        var split = -1
        var maxDeviation = 0.0
        for (index in start + 1 until end) {
            val x = points[index].x - first.x
            val y = points[index].y - first.y
            val t = if (length == 0) 0.0 else ((x * dx + y * dy).toDouble() / length).coerceIn(0.0, 1.0)
            val rx = x - dx * t
            val ry = y - dy * t
            val error = rx * rx + ry * ry
            if (error > maxDeviation) {
                split = index
                maxDeviation = error
            }
        }
        if (split != -1) sections.add(InkSection(start, end, split, maxDeviation))
    }

    addSection(0, points.lastIndex)
    while (kept.size < inkPointLimit && sections.isNotEmpty()) {
        val section = sections.remove()
        kept.add(section.split)
        addSection(section.start, section.split)
        addSection(section.split, section.end)
    }
    return kept.map(points::get)
}
