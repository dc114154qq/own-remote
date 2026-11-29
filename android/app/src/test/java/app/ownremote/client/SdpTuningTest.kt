package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SdpTuningTest {
    @Test
    fun prefersH264WithPairedRtxAndAddsStartBitrate() {
        val sdp = listOf(
            "v=0",
            "m=audio 9 UDP/TLS/RTP/SAVPF 111",
            "a=fingerprint:sha-256 01:23:45",
            "m=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 98",
            "a=fingerprint:sha-256 01:23:45",
            "a=rtpmap:96 VP8/90000",
            "a=rtpmap:97 rtx/90000",
            "a=fmtp:97 apt=96",
            "a=rtpmap:102 H264/90000",
            "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
            "a=rtpmap:103 rtx/90000",
            "a=fmtp:103 apt=102",
            "a=rtpmap:98 VP9/90000",
        ).joinToString("\r\n")

        val tuned = tuneVideoSdp(sdp)
        assertTrue(tuned.contains("m=video 9 UDP/TLS/RTP/SAVPF 102 103 96 97 98"))
        assertTrue(tuned.contains("a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-start-bitrate=4000;x-google-min-bitrate=500"))
        assertTrue(tuned.contains("a=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-start-bitrate=4000;x-google-min-bitrate=500"))
        assertTrue(tuned.contains("a=fingerprint:sha-256 01:23:45"))
    }

    @Test
    fun omitsOnlyTheVideoStartHintForBothOfferAndRestart() {
        val offer = listOf(
            "v=0",
            "m=audio 9 UDP/TLS/RTP/SAVPF 111",
            "a=fmtp:111 minptime=10;useinbandfec=1",
            "m=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103",
            "a=fingerprint:sha-256 01:23:45",
            "a=ice-ufrag:old1",
            "a=rtpmap:96 VP8/90000",
            "a=rtpmap:97 rtx/90000",
            "a=fmtp:97 apt=96",
            "a=rtpmap:102 H264/90000",
            "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
            "a=rtpmap:103 rtx/90000",
            "a=fmtp:103 apt=102",
        ).joinToString("\n", postfix = "\n")

        val baseline = tuneVideoSdp(offer)
        val expected = baseline.replace("x-google-start-bitrate=4000;", "")
        val experimental = tuneVideoSdp(offer, omitStartBitrate = true)
        assertEquals(expected, experimental)
        assertEquals(experimental, tuneVideoSdp(experimental, omitStartBitrate = true))
        assertTrue(experimental.contains("a=fmtp:96 x-google-min-bitrate=500\n"))
        assertTrue(experimental.contains("a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-min-bitrate=500\n"))

        val restart = baseline.replace("a=ice-ufrag:old1", "a=ice-ufrag:new2").replace("\n", "\r\n")
        val expectedRestart = expected.replace("a=ice-ufrag:old1", "a=ice-ufrag:new2").replace("\n", "\r\n")
        assertEquals(expectedRestart, tuneVideoSdp(restart, omitStartBitrate = true))
    }
}
