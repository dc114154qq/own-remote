package app.ownremote.client

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.ln
import kotlin.math.max

internal data class TouchpadVector(val x: Float, val y: Float)

internal class TouchpadVelocityHistory {
    private data class Sample(val time: Long, val x: Float, val y: Float)
    private val samples = ArrayDeque<Sample>()

    fun reset() = samples.clear()

    fun record(time: Long, x: Float, y: Float) {
        val last = samples.lastOrNull()
        if (last != null && time < last.time) return
        if (last?.time == time) samples.removeLast()
        if (samples.size == 20) samples.removeFirst()
        samples.addLast(Sample(time, x, y))
    }

    fun fling(displacement: TouchpadVector, density: Float): TouchpadVector? {
        if (max(abs(displacement.x), abs(displacement.y)) <= 8f * density || samples.size < 3) return null
        val latest = samples.last()
        var previousTime = latest.time
        val recent = samples.asReversed().takeWhile {
            val include = latest.time - it.time <= 100 && previousTime - it.time <= 40
            previousTime = it.time
            include
        }
        if (recent.size < 3) return null

        // Fit position = a + b*t + c*t² in a window ending at the release.
        // Centering both time terms removes the intercept from the normal equations.
        val times = recent.map { (it.time - latest.time) / 100.0 }
        val meanTime = times.average()
        val meanSquaredTime = times.sumOf { it * it } / times.size
        var tt = 0.0
        var tq = 0.0
        var qq = 0.0
        var tx = 0.0
        var qx = 0.0
        var ty = 0.0
        var qy = 0.0
        for ((index, point) in recent.withIndex()) {
            val time = times[index]
            val t = time - meanTime
            val q = time * time - meanSquaredTime
            val x = (point.x - latest.x).toDouble()
            val y = (point.y - latest.y).toDouble()
            tt += t * t
            tq += t * q
            qq += q * q
            tx += t * x
            qx += q * x
            ty += t * y
            qy += q * y
        }
        val det = tt * qq - tq * tq
        if (det <= 1e-12) return null
        val vx = ((tx * qq - qx * tq) * 10.0 / det).toFloat()
        val vy = ((ty * qq - qy * tq) * 10.0 / det).toFloat()
        return TouchpadVector(vx, vy).takeIf { vx.isFinite() && vy.isFinite() && max(abs(vx), abs(vy)) > 50f * density }
    }
}

internal class TouchpadDecay(private val velocity: TouchpadVector) {
    private val duration = ln(hypot(velocity.x.toDouble(), velocity.y.toDouble()) / 0.1) / 8.4
    private var elapsed = 0.0

    fun advance(seconds: Double): TouchpadVector? {
        if (elapsed >= duration) return null
        val next = seconds.coerceIn(elapsed, duration)
        val scale = ((exp(-8.4 * elapsed) - exp(-8.4 * next)) / 8.4).toFloat()
        elapsed = next
        return TouchpadVector(velocity.x * scale, velocity.y * scale)
    }
}

internal fun touchpadWheel(dx: Float, dy: Float, followFinger: Boolean, middle: Boolean): TouchpadVector {
    fun amount(delta: Float): Int {
        if (middle) return delta.toInt()
        val magnitude = abs(delta)
        val gain = when {
            magnitude < 20f -> 1f
            magnitude < 40f -> 2f
            else -> 4f
        }
        val signed = ceil(magnitude * gain).toInt().coerceAtMost(120)
        return if (delta < 0f) -signed else signed
    }
    val x = amount(dx)
    val y = amount(dy)
    val sign = if (followFinger) -1f else 1f
    return if (abs(x) >= abs(y)) TouchpadVector(x * sign, 0f) else TouchpadVector(0f, y * sign)
}
