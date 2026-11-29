package app.ownremote.client

import kotlin.math.abs

internal data class TrackpadStep(val dx: Int, val dy: Int)

internal class PendingRelativeMoves {
    data class Move(val step: TrackpadStep, val preciseTrackpad: Boolean)

    private class Batch(var x: Int, var y: Int, val preciseTrackpad: Boolean)
    private val batches = ArrayDeque<Batch>()
    private var distance = 0L
    val hasMoves get() = batches.isNotEmpty()

    fun append(step: TrackpadStep, preciseTrackpad: Boolean): Boolean {
        val extra = abs(step.dx.toLong()) + abs(step.dy.toLong())
        if (extra == 0L) return true
        if (distance + extra > 65_536L) return false
        val previous = batches.lastOrNull()
        if (previous != null && previous.preciseTrackpad == preciseTrackpad &&
            (!preciseTrackpad || !reverses(previous.x, step.dx) && !reverses(previous.y, step.dy))) {
            distance -= abs(previous.x).toLong() + abs(previous.y).toLong()
            previous.x += step.dx
            previous.y += step.dy
            if (previous.x == 0 && previous.y == 0) batches.removeLast()
            else distance += abs(previous.x).toLong() + abs(previous.y).toLong()
        } else {
            if (batches.size >= 128) return false
            batches.addLast(Batch(step.dx, step.dy, preciseTrackpad))
            distance += extra
        }
        return true
    }

    fun peek(): Move? = batches.firstOrNull()?.let { batch ->
        Move(TrackpadStep(batch.x.coerceIn(-2000, 2000), batch.y.coerceIn(-2000, 2000)), batch.preciseTrackpad)
    }

    fun consume(move: Move) {
        val batch = batches.first()
        batch.x -= move.step.dx
        batch.y -= move.step.dy
        distance -= abs(move.step.dx).toLong() + abs(move.step.dy).toLong()
        if (batch.x == 0 && batch.y == 0) batches.removeFirst()
    }

    fun clear() {
        batches.clear()
        distance = 0
    }

    private fun reverses(left: Int, right: Int) = left != 0 && right != 0 && (left < 0) != (right < 0)
}

internal class TrackpadHistory {
    val pending = ArrayDeque<TrackpadStep>(limit)
    var epoch = 0
        private set
    var active = false
        private set
    private var lastSequence = 0
    var first = 1
        private set

    fun begin() {
        check(!active && epoch < Int.MAX_VALUE)
        epoch++
        active = true
        lastSequence = 0
        first = 1
    }

    fun add(step: TrackpadStep) {
        check(active && pending.size < limit && lastSequence < Int.MAX_VALUE - 1)
        pending.addLast(step)
        lastSequence++
    }

    fun acknowledge(epoch: Int, sequence: Int) {
        if (!active || epoch != this.epoch || sequence !in first..lastSequence) return
        repeat(sequence - first + 1) { pending.removeFirst() }
        first = sequence + 1
    }

    fun discard() {
        active = false
        pending.clear()
    }

    companion object {
        const val limit = 16
    }
}
