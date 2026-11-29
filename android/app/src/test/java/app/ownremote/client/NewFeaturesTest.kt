package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class NewFeaturesTest {
    @Test
    fun gamepadStateEncodes18ByteLittleEndianFrame() {
        val state = GamepadState(
            buttons = XInputButton.A or XInputButton.DPAD_UP,
            leftTrigger = 128,
            rightTrigger = 255,
            thumbLX = -32768,
            thumbLY = 32767,
            thumbRX = -1234,
            thumbRY = 5678,
        )
        val raw = state.encode(seq = 42, slot = 1, flags = 1)
        assertEquals(GamepadState.FRAME_BYTES, raw.size)
        val buf = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(42, buf.int)
        assertEquals(1, buf.get().toInt() and 0xFF)
        assertEquals(1, buf.get().toInt() and 0xFF)
        assertEquals(0x1001, buf.short.toInt() and 0xFFFF)
        assertEquals(128, buf.get().toInt() and 0xFF)
        assertEquals(255, buf.get().toInt() and 0xFF)
        assertEquals(-32768, buf.short.toInt())
        assertEquals(32767, buf.short.toInt())
        assertEquals(-1234, buf.short.toInt())
        assertEquals(5678, buf.short.toInt())
    }

    @Test
    fun gameLayoutSupportsPresetsMacrosAlphaAndFloatingWasd() {
        for (landscape in listOf(true, false)) {
            val presets = GameLayout.presets(landscape)
            assertEquals(6, presets.size)
            for ((_, controls) in presets) {
                val encoded = GameLayout.encode(controls)
                assertEquals(controls, GameLayout.decode(encoded))
            }
        }
        val macro = GameControl(
            id = "combo1",
            binding = GameBinding.Macro("跳蹲", listOf(MacroStep("Space", 50), MacroStep("ControlLeft", 80))),
            x = .5f, y = .5f, width = .12f, height = .12f, alpha = .65f,
        )
        val decoded = GameLayout.decode(GameLayout.encode(listOf(macro)))
        assertEquals(listOf(macro), decoded)
    }

    @Test
    fun videoQualityAndSdpSupport144Fps100Mbps444AndHdr() {
        val q = VideoQuality(3840, 2160, 144, 100_000, chroma444 = true, hdr = true)
        assertEquals(q, VideoQuality.decodePreference(q.encodePreference()))
        assertTrue(q.summary().contains("144 fps"))
        assertTrue(q.summary().contains("100 Mbps"))
        assertTrue(q.summary().contains("4:4:4"))
        assertTrue(q.summary().contains("HDR"))

        val sdp = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96 98 100 102 103",
            "a=rtpmap:96 VP8/90000",
            "a=rtpmap:98 VP9/90000",
            "a=fmtp:98 profile-id=1",
            "a=rtpmap:100 AV1/90000",
            "a=fmtp:100 profile=2",
            "a=rtpmap:102 H264/90000",
            "a=fmtp:102 packetization-mode=1;profile-level-id=42e01f",
            "a=rtpmap:103 rtx/90000",
            "a=fmtp:103 apt=102",
        ).joinToString("\r\n")

        assertTrue(tuneVideoSdp(sdp, chroma444 = true).contains("m=video 9 UDP/TLS/RTP/SAVPF 98 100 102 103 96"))
        assertTrue(tuneVideoSdp(sdp, hdr = true).contains("m=video 9 UDP/TLS/RTP/SAVPF 100 102 103 98 96"))
        assertTrue(tuneVideoSdp(sdp).contains("m=video 9 UDP/TLS/RTP/SAVPF 102 103 96 98 100"))

        val sdpWithHevc = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 104 105 102 103",
            "a=rtpmap:104 H265/90000",
            "a=fmtp:104 profile-id=2",
            "a=rtpmap:105 rtx/90000",
            "a=fmtp:105 apt=104",
            "a=rtpmap:102 H264/90000",
            "a=fmtp:102 packetization-mode=1;profile-level-id=42e01f",
            "a=rtpmap:103 rtx/90000",
            "a=fmtp:103 apt=102",
        ).joinToString("\r\n")
        val noHevc = tuneVideoSdp(sdpWithHevc, hdr = true, disableH265 = true)
        assertTrue(noHevc.contains("m=video 9 UDP/TLS/RTP/SAVPF 102 103"))
        assertFalse(noHevc.contains("H265"))
        assertEquals(2560, androidDecoderMaxDimension("Lenovo", "TB371FC"))
        assertEquals(null, androidDecoderMaxDimension("Xiaomi", "24129PN74C"))
    }

    @Test
    fun signalingProxyValidatesAndRoundTripsConfig() {
        val socks = SignalProxyConfig(
            mode = SignalProxyMode.MANUAL,
            protocol = "socks5",
            host = "127.0.0.1",
            port = 7890,
            username = "alice",
            password = "secret",
        )
        assertTrue(socks.valid())
        assertEquals(socks, SignalProxyConfig.fromJson(socks.toJson().toString()))
        assertFalse(socks.copy(port = 0).valid())
        assertFalse(socks.copy(username = "", password = "secret").valid())
        assertFalse(socks.copy(host = "bad host").valid())
        assertNotNull(SessionPermissions.filesOnly)
        assertEquals(listOf("view", "files"), SessionPermissions.filesOnly.scopes())
    }
}
