package app.ownremote.client

import kotlin.math.abs
import kotlin.math.max

internal class StableVideoViewport {
    var size: Pair<Int, Int>? = null
        private set
    private var revision = -1

    fun frame(width: Int, height: Int, displayRevision: Int): Boolean {
        if (width <= 0 || height <= 0) return false
        val old = size
        if (old != null && revision == displayRevision) {
            val oldRatio = old.first.toDouble() / old.second
            val ratio = width.toDouble() / height
            if (abs(oldRatio - ratio) / max(oldRatio, ratio) <= 0.02) return false
        }
        size = width to height
        revision = displayRevision
        return true
    }

    fun reset() {
        size = null
        revision = -1
    }
}
