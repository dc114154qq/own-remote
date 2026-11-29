package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.exp

class VirtualTouchpadMotionTest {
    @Test fun `quadratic fit measures signed velocity at lift`() {
        val history = TouchpadVelocityHistory()
        for (time in 0L..100L step 10) {
            val t = time / 1000f
            history.record(time, 110f + 240f * t + 1200f * t * t, 50f - 120f * t)
        }
        val velocity = requireNotNull(history.fling(TouchpadVector(36f, -12f), density = 2f))
        assertEquals(480f, velocity.x, .01f)
        assertEquals(-120f, velocity.y, .01f)
    }

    @Test fun `fling requires movement and recent connected samples`() {
        val history = TouchpadVelocityHistory()
        history.record(0, 0f, 0f)
        history.record(10, 5f, 0f)
        history.record(20, 10f, 0f)
        assertNull(history.fling(TouchpadVector(10f, 0f), density = 2f))
        assertNotNull(history.fling(TouchpadVector(10f, 0f), density = 1f))
        history.record(61, 10f, 0f)
        assertNull(history.fling(TouchpadVector(20f, 0f), density = 1f))
        history.reset()
        for (time in 0L..30L step 10) history.record(time, time / 20f, 0f)
        assertNull(history.fling(TouchpadVector(10f, 0f), density = 1f))
    }

    @Test fun `decay integrates frame intervals and stops at the speed threshold`() {
        val decay = TouchpadDecay(TouchpadVector(840f, -420f))
        val first = requireNotNull(decay.advance(.04))
        val second = requireNotNull(decay.advance(.2))
        assertEquals((100.0 * (1 - exp(-8.4 * .2))).toFloat(), first.x + second.x, .001f)
        assertEquals(-(first.x + second.x) / 2f, first.y + second.y, .001f)
        val tail = requireNotNull(decay.advance(10.0))
        assertTrue(tail.x > 0f)
        assertNull(decay.advance(11.0))
    }

    @Test fun `wheel uses one dominant axis and distinct middle button scaling`() {
        assertEquals(TouchpadVector(40f, 0f), touchpadWheel(20f, 19f, false, false))
        assertEquals(TouchpadVector(0f, 120f), touchpadWheel(30f, -40f, true, false))
        assertEquals(TouchpadVector(20f, 0f), touchpadWheel(20.9f, 19f, false, true))
        assertEquals(TouchpadVector(0f, -1f), touchpadWheel(0f, 1.9f, true, true))
    }
}
