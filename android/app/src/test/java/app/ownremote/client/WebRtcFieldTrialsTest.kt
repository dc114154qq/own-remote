package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebRtcFieldTrialsTest {
    @Test
    fun buildsVerifiedFieldTrialsAndAppendsOptionalReceivePlayoutProbe() {
        val base = buildWebRtcFieldTrials()
        assertTrue(base.endsWith("/"))
        assertTrue(base.contains("WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/"))
        assertTrue(base.contains("WebRTC-DontIncreaseDelayBasedBweInAlr/Disabled/"))
        assertTrue(base.contains("WebRTC-FrameDropper/Disabled/"))
        assertTrue(base.contains("WebRTC-VideoRateControl/alr_probing:true/"))
        assertTrue(base.contains("WebRTC-Bwe-AllocationProbing/probe_max_allocation:true/"))
        assertTrue(base.contains("WebRTC-Bwe-SafeResetOnRouteChange/Enabled,ack/"))
        assertTrue(base.contains("WebRTC-Pacer-FastRetransmissions/Enabled/"))
        assertTrue(base.contains("WebRTC-AddPacingToCongestionWindowPushback/Enabled/"))
        assertTrue(base.contains("WebRTC-ProbingScreenshareBwe/1.6,6,80,95,-60,3/"))
        assertTrue(base.contains("WebRTC-KeyframeInterval/min_keyframe_send_interval_ms:600/"))
        assertTrue(base.contains("WebRTC-SpsPpsIdrIsH264Keyframe/Enabled/"))
        assertFalse(base.contains("WebRTC-ForcePlayoutDelay/"))
        assertFalse(base.contains("WebRTC-PcFactoryDefaultBitrates"))
        assertFalse(base.contains("WebRTC-VideoPlayoutDelayZero"))

        val withProbe = buildWebRtcFieldTrials(forceReceivePlayoutDelay = true)
        assertTrue(withProbe.contains("WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:100/"))

        val overridden = buildWebRtcFieldTrials(extra = listOf("WebRTC-FrameDropper" to "Enabled"))
        val names = overridden.split('/').filterIndexed { idx, _ -> idx % 2 == 0 && idx + 1 < overridden.split('/').size }
        assertEquals(names.size, names.toSet().size)
        assertTrue(overridden.contains("WebRTC-FrameDropper/Enabled/"))
    }
}
