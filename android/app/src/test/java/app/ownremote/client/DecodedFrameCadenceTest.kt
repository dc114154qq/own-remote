package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DecodedFrameCadenceTest {
    @Test
    fun `presented fps counts actual swaps including idle and recovery`() {
        val fps = PresentedFrameRate()
        assertNull(fps.framesPerSecond(900))
        for (frame in 0..60) fps.onFrame(frame * 1000L / 60)
        assertNull(fps.framesPerSecond(999))
        assertEquals(60, fps.framesPerSecond(1000))
        fps.onFrame(1500)
        fps.onFrame(2000)
        assertEquals(2, fps.framesPerSecond(2000))
        assertEquals(0, fps.framesPerSecond(3000))
        for (frame in 1..144) fps.onFrame(3000 + frame * 1000L / 144)
        assertEquals(144, fps.framesPerSecond(4000))
    }

    @Test
    fun `equal frame counts can have a different longest delivery gap`() {
        val cadence = DecodedFrameCadence()
        for (frame in 0..20) cadence.onFrame(frame * 16L, 1, 1920, 1080)
        cadence.onFrame(400, 1, 1920, 1080)
        assertEquals("渲染器收帧间隔 p95 16 ms · 最长 80 ms", cadence.summary(410, 1))
        assertEquals("渲染器收帧间隔 p95 16 ms · 最长 80 ms · 最近一帧 125 ms 前", cadence.summary(525, 1))
        assertEquals("渲染器收帧中断 2100 ms", cadence.summary(2500, 1))
    }

    @Test
    fun `new display clears old gaps and a bounded history supports high sample rates`() {
        val cadence = DecodedFrameCadence()
        for (frame in 0..700) cadence.onFrame(frame * 4L, 1, 1920, 1080)
        assertEquals("渲染器收帧间隔 p95 4 ms · 最长 4 ms", cadence.summary(2800, 1))
        assertNull(cadence.summary(2800, 2))
        for (frame in 0..5) cadence.onFrame(3000 + frame * 20L, 2, 1280, 800)
        assertEquals("渲染器收帧间隔 p95 20 ms · 最长 20 ms", cadence.summary(3100, 2))
    }

    @Test
    fun `reports the frame gap at a resolution change until the display changes`() {
        val cadence = DecodedFrameCadence()
        cadence.onFrame(500, 1, 1920, 1080)
        assertNull(cadence.resolutionSummary(500, 1))
        cadence.onFrame(645, 1, 1280, 720)
        cadence.onFrame(661, 1, 1280, 720)
        assertEquals("分辨率 1920×1080 → 1280×720 · 切换帧间隔 145 ms · 5 秒前",
            cadence.resolutionSummary(5700, 1))
        cadence.onFrame(5710, 2, 1600, 900)
        assertNull(cadence.resolutionSummary(5710, 2))
        assertNull(cadence.resolutionSummary(5710, 1))
    }
}
