package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackpadHistoryTest {
    @Test
    fun aTrackpadReversalRemainsSeparateWhenQueuedAtTheScreenEdge() {
        val queue = PendingRelativeMoves()
        assertTrue(queue.append(TrackpadStep(80, 5), preciseTrackpad = true))
        assertTrue(queue.append(TrackpadStep(20, 5), preciseTrackpad = true))
        assertTrue(queue.append(TrackpadStep(-45, 10), preciseTrackpad = true))
        var x = 980
        val sent = mutableListOf<TrackpadStep>()
        while (queue.hasMoves) {
            val next = queue.peek()!!
            sent.add(next.step)
            x = (x + next.step.dx).coerceIn(0, 1000)
            queue.consume(next)
        }
        assertEquals(listOf(TrackpadStep(100, 10), TrackpadStep(-45, 10)), sent)
        assertEquals(955, x)
    }

    @Test
    fun relativeMouseAndTrackpadKeepSeparateModesAndBoundedChunks() {
        val queue = PendingRelativeMoves()
        assertTrue(queue.append(TrackpadStep(4500, 10), preciseTrackpad = true))
        assertTrue(queue.append(TrackpadStep(-7, 0), preciseTrackpad = false))
        assertFalse(queue.append(TrackpadStep(Int.MIN_VALUE, 0), preciseTrackpad = false))
        for (step in listOf(TrackpadStep(2000, 10), TrackpadStep(2000, 0), TrackpadStep(500, 0))) {
            val next = queue.peek()!!
            assertEquals(PendingRelativeMoves.Move(step, preciseTrackpad = true), next)
            queue.consume(next)
        }
        assertEquals(PendingRelativeMoves.Move(TrackpadStep(-7, 0), preciseTrackpad = false), queue.peek())
        queue.clear()
        assertFalse(queue.hasMoves)
        assertNull(queue.peek())
    }

    @Test
    fun dropsOnlyAcknowledgedPrefixWithoutChangingStepOrder() {
        val history = TrackpadHistory()
        history.begin()
        val outward = TrackpadStep(80, 0)
        val reversal = TrackpadStep(-45, 0)
        history.add(outward)
        history.add(reversal)
        history.acknowledge(2, 1)
        history.acknowledge(1, 3)
        assertEquals(listOf(outward, reversal), history.pending.toList())
        history.acknowledge(1, 1)
        history.acknowledge(1, 1)
        assertEquals(2, history.first)
        assertEquals(listOf(reversal), history.pending.toList())
        history.acknowledge(1, 2)
        assertEquals(3, history.first)
        assertEquals(emptyList<TrackpadStep>(), history.pending.toList())
    }

    @Test
    fun boundsHistoryAndIgnoresLateAcknowledgmentsAfterReset() {
        val history = TrackpadHistory()
        history.begin()
        repeat(TrackpadHistory.limit) { history.add(TrackpadStep(1, 0)) }
        assertThrows(IllegalStateException::class.java) { history.add(TrackpadStep(2, 0)) }
        history.discard()
        assertFalse(history.active)
        history.begin()
        history.add(TrackpadStep(-4, 3))
        history.acknowledge(1, 16)
        assertEquals(2, history.epoch)
        assertEquals(1, history.first)
        assertEquals(listOf(TrackpadStep(-4, 3)), history.pending.toList())
    }
}
