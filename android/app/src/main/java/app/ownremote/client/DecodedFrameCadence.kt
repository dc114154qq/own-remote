package app.ownremote.client

internal class DecodedFrameCadence {
    private data class ResolutionChange(
        val oldWidth: Int, val oldHeight: Int, val width: Int, val height: Int,
        val atMs: Long, val gapMs: Long,
    )

    private val gaps = LongArray(480)
    private val ends = LongArray(gaps.size)
    private var next = 0
    private var count = 0
    private var lastFrameMs = Long.MIN_VALUE
    private var revision: Int? = null
    private var frameWidth = 0
    private var frameHeight = 0
    private var resolutionChange: ResolutionChange? = null

    @Synchronized
    fun onFrame(nowMs: Long, displayRevision: Int, width: Int, height: Int) {
        if (revision != displayRevision) {
            revision = displayRevision
            next = 0
            count = 0
            lastFrameMs = Long.MIN_VALUE
            frameWidth = 0
            frameHeight = 0
            resolutionChange = null
        }
        if (nowMs < lastFrameMs) return
        if (lastFrameMs != Long.MIN_VALUE) {
            ends[next] = nowMs
            gaps[next] = nowMs - lastFrameMs
            next = (next + 1) % gaps.size
            count = minOf(count + 1, gaps.size)
        }
        if (width > 0 && height > 0) {
            if (frameWidth > 0 && (frameWidth != width || frameHeight != height)) {
                resolutionChange = ResolutionChange(frameWidth, frameHeight, width, height, nowMs, nowMs - lastFrameMs)
            }
            frameWidth = width
            frameHeight = height
        }
        lastFrameMs = nowMs
    }

    @Synchronized
    fun resolutionSummary(nowMs: Long, displayRevision: Int): String? {
        val change = resolutionChange ?: return null
        if (revision != displayRevision || nowMs < change.atMs) return null
        val ageSeconds = (nowMs - change.atMs) / 1000
        return "分辨率 ${change.oldWidth}×${change.oldHeight} → ${change.width}×${change.height} · " +
            "切换帧间隔 ${change.gapMs} ms · ${ageSeconds} 秒前"
    }

    @Synchronized
    fun summary(nowMs: Long, displayRevision: Int): String? {
        if (revision != displayRevision || lastFrameMs == Long.MIN_VALUE || nowMs < lastFrameMs) return null
        val recent = LongArray(count)
        val cutoff = nowMs - 2_000
        var size = 0
        while (size < count) {
            val index = (next - size - 1 + gaps.size) % gaps.size
            if (ends[index] <= cutoff) break
            recent[size++] = gaps[index]
        }
        val openGap = nowMs - lastFrameMs
        if (size < 5) return if (openGap >= 100) "渲染器收帧中断 $openGap ms" else null
        recent.sort(0, size)
        val p95 = recent[(size * 95 + 99) / 100 - 1]
        val longest = recent[size - 1]
        return buildString {
            append("渲染器收帧间隔 p95 $p95 ms · 最长 $longest ms")
            if (openGap >= 100) append(" · 最近一帧 $openGap ms 前")
        }
    }
}

/** Samples EGL swaps over one second independently of the RTP statistics polling interval. */
internal class PresentedFrameRate {
    private val timestamps = LongArray(256)
    private var recordingSince: Long? = null
    private var next = 0
    private var count = 0

    @Synchronized
    fun onFrame(nowMs: Long) {
        if (recordingSince == null) recordingSince = nowMs
        timestamps[next] = nowMs
        next = (next + 1) % timestamps.size
        count = minOf(count + 1, timestamps.size)
    }

    @Synchronized
    fun framesPerSecond(nowMs: Long): Int? {
        val since = recordingSince ?: return null
        if (nowMs - since < 1_000) return null
        val start = nowMs - 1_000
        var frames = 0
        for (offset in 1..count) {
            val at = timestamps[(next - offset + timestamps.size) % timestamps.size]
            if (at <= start) break
            if (at <= nowMs) frames++
        }
        return frames.takeIf { it <= 240 }
    }
}
