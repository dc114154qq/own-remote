package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AnswerBindingTest {
    private val first = List(32) { "AA" }.joinToString(":")
    private val second = List(32) { "BB" }.joinToString(":")

    @Test
    fun unknownPeerMustProvePairing() {
        assertFalse(validInitialProof(false, "proof", null))
        assertFalse(validInitialProof(false, "proof", "wrong"))
        assertTrue(validInitialProof(false, "proof", "proof"))
    }

    @Test
    fun pinnedPeerMayOmitProofAndAlwaysValidatesSuppliedProof() {
        assertTrue(validInitialProof(true, null, null))
        assertTrue(validInitialProof(true, "proof", null))
        assertTrue(validInitialProof(true, "proof", "proof"))
        assertFalse(validInitialProof(true, "proof", ""))
        assertFalse(validInitialProof(true, null, "proof"))
    }

    @Test
    fun answerBindingMatchesTheFingerprintAndPermissionSets() {
        val initial = AnswerBinding(fingerprints(first, second), setOf("view", "input"))
        assertEquals(initial, AnswerBinding(fingerprints(second.lowercase(), first, first), setOf("input", "view")))
        assertNotEquals(initial, AnswerBinding(fingerprints(first), initial.permissions))
        assertNotEquals(initial, AnswerBinding(initial.fingerprints, setOf("view")))
        assertNotEquals(initial, AnswerBinding(initial.fingerprints, setOf("view", "input", "clipboard")))
        assertNotEquals(initial, initial.copy(separateAudio = true))
    }

    @Test
    fun lowLatencySoundConfirmationRequiresSeparateSendingStreams() {
        val answer = listOf("v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", "a=msid:sound track-a",
            "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", "a=msid:picture track-v").joinToString("\r\n")
        assertTrue(confirmedSeparateAudio(true, true, answer))
        assertFalse(confirmedSeparateAudio(true, null, answer))
        assertFalse(confirmedSeparateAudio(true, false, answer))
        assertThrows(IllegalArgumentException::class.java) { confirmedSeparateAudio(false, true, answer) }
        assertThrows(IllegalArgumentException::class.java) { confirmedSeparateAudio(true, "true", answer) }
        for (invalid in listOf(
            answer.replace("msid:sound", "msid:picture"),
            answer.replaceFirst("sendonly", "recvonly"),
            answer.replace("m=audio 9", "m=audio 0"),
            answer.replace("msid:sound", "msid:-"),
            answer.replace("a=msid:sound track-a", "a=msid:sound track-a\r\na=msid:other track-a"),
        )) {
            assertThrows(IllegalArgumentException::class.java) { confirmedSeparateAudio(true, true, invalid) }
        }
    }

    @Test
    fun rejectsMissingOrNonSha256Fingerprints() {
        assertThrows(IllegalArgumentException::class.java) { AnswerBinding.fingerprints("v=0") }
        assertThrows(IllegalArgumentException::class.java) {
            AnswerBinding.fingerprints("v=0\r\na=fingerprint:sha-256 $first\r\na=fingerprint:sha-1 $second")
        }
    }

    @Test
    fun fileOnlyMediaRequiresExactlyOneActiveWebRtcDataSection() {
        val data = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel"
        val prefix = "v=0\r\na=fingerprint:sha-256 $first\r\n"
        assertTrue(AnswerBinding.hasFileOnlyMedia("$prefix$data\r\na=sctp-port:5000\r\n"))
        assertFalse(AnswerBinding.hasFileOnlyMedia(prefix))
        for (extra in listOf(data, "m=video 9 UDP/TLS/RTP/SAVPF 96", "  M=audio 0 UDP/TLS/RTP/SAVPF 111")) {
            assertFalse(AnswerBinding.hasFileOnlyMedia("$prefix$data\r\n$extra"))
        }
        assertFalse(AnswerBinding.hasFileOnlyMedia(prefix + data.replace(" 9 ", " 0 ")))
        assertFalse(AnswerBinding.hasFileOnlyMedia(prefix + data.replace(" 9 ", " 65536 ")))
        assertFalse(AnswerBinding.hasFileOnlyMedia(prefix + data.replace("UDP/DTLS/SCTP", "TCP/MSRP")))
    }

    @Test
    fun automaticReconnectRequiresExactSignedSessionAndRememberedGrant() {
        val old = "previous-session"
        val requested = listOf("view", "input")
        val granted = requested.reversed().toSet()
        assertTrue(validRecoveryAnswer(old, old, true, true, granted, requested))
        assertFalse(validRecoveryAnswer(old, old, false, true, granted, requested))
        assertFalse(validRecoveryAnswer(old, old, true, false, granted, requested))
        assertFalse(validRecoveryAnswer(old, "different-session", true, true, granted, requested))
        assertFalse(validRecoveryAnswer(old, null, true, true, granted, requested))
        assertFalse(validRecoveryAnswer(old, old, true, true, setOf("view"), requested))
        assertFalse(validRecoveryAnswer(old, old, true, true, granted + "files", requested))
        assertFalse(validRecoveryAnswer(null, old, true, true, granted, requested))
        assertTrue(validRecoveryAnswer(null, null, null, false, granted, requested))
    }

    @Test
    fun fileOnlyReconnectDoesNotAcceptScreenPermissionOrMissingGrant() {
        val requested = listOf("files")
        assertTrue(validRecoveryAnswer("old", "old", true, true, setOf("files"), requested))
        assertFalse(validRecoveryAnswer("old", "old", true, true, setOf("view", "files"), requested))
        assertFalse(validRecoveryAnswer("old", "old", false, true, setOf("files"), requested))
    }

    private fun fingerprints(vararg values: String) =
        AnswerBinding.fingerprints(values.joinToString("\r\n") { "a=fingerprint:sha-256 $it" })
}
