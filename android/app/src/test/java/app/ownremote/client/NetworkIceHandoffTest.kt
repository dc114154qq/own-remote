package app.ownremote.client

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkIceHandoffTest {
    @Test
    fun ignoresPairChangesUntilTheSignedAnswerIsApplied() {
        val handoff = NetworkIceHandoff("old", 10L)
        assertFalse(handoff.ready("new", 150, 10_000))
        handoff.answered(10_000)
        assertFalse(handoff.ready("new", null, 10_010))
        assertFalse(handoff.ready("new", 0, 10_025))
        assertTrue(handoff.ready("new", 150, 10_050))
    }

    @Test
    fun waitsForPostAnswerTrafficBeforeRetainingAnOldPair() {
        val handoff = NetworkIceHandoff("old", 10L)
        handoff.answered(100)
        assertFalse(handoff.ready("old", 20, 200))
        assertFalse(handoff.ready("old", 30, 3_590))
        assertFalse(handoff.ready("old", 30, 4_000))
        assertFalse(handoff.ready("old", null, 4_500))
        assertTrue(handoff.ready("old", 50, 5_000))
    }

    @Test
    fun idleFileSessionCanAdoptANewPairWithoutPayload() {
        val handoff = NetworkIceHandoff("old", 10L)
        assertFalse(handoff.ready("new", 0, 1_000L, idleFileChannelOpen = true))
        handoff.answered(1_000L)
        assertFalse(handoff.ready("new", null, 1_020L, idleFileResponses = 0L))
        assertTrue(handoff.ready("new", 0L, 1_030L, idleFileResponses = 1L))
        assertTrue(handoff.ready("new", null, 1_040L, idleFileChannelOpen = true))
    }

    @Test
    fun openIdleFileChannelAloneCannotConfirmOldPair() {
        val handoff = NetworkIceHandoff("old", 10L)
        handoff.answered(1_000L)
        assertFalse(handoff.ready("old", null, 1_010L, idleFileResponses = 1L, idleFileChannelOpen = true))
        assertFalse(handoff.ready("old", null, 4_510L, idleFileResponses = 1L, idleFileChannelOpen = true))
        assertTrue(handoff.ready("old", null, 4_520L, idleFileResponses = 2L, idleFileChannelOpen = true))
    }
}
