package app.ownremote.client

// Subset of UU Remote 4.49.0 (libstreamer.so / streamer.dll) production WebRTC
// field trials verified present in our shipped Android WebRTC 144 AAR and
// Windows Electron 45.4.1 binaries.
internal val defaultWebRtcFieldTrials: List<Pair<String, String>> = listOf(
    "WebRTC-ForceSendPlayoutDelay" to "min_ms:0,max_ms:0",
    "WebRTC-DontIncreaseDelayBasedBweInAlr" to "Disabled",
    "WebRTC-FrameDropper" to "Disabled",
    "WebRTC-VideoRateControl" to "alr_probing:true",
    "WebRTC-Bwe-AllocationProbing" to "probe_max_allocation:true",
    "WebRTC-Bwe-SafeResetOnRouteChange" to "Enabled,ack",
    "WebRTC-Pacer-FastRetransmissions" to "Enabled",
    "WebRTC-AddPacingToCongestionWindowPushback" to "Enabled",
    "WebRTC-ProbingScreenshareBwe" to "1.6,6,80,95,-60,3",
    "WebRTC-KeyframeInterval" to "min_keyframe_send_interval_ms:600",
    "WebRTC-SpsPpsIdrIsH264Keyframe" to "Enabled",
)

internal fun buildWebRtcFieldTrials(
    forceReceivePlayoutDelay: Boolean = false,
    extra: List<Pair<String, String>> = emptyList(),
): String {
    val entries = LinkedHashMap<String, String>()
    for ((name, value) in defaultWebRtcFieldTrials) entries[name] = value
    if (forceReceivePlayoutDelay) entries["WebRTC-ForcePlayoutDelay"] = "min_ms:0,max_ms:100"
    for ((name, value) in extra) {
        if (name.isNotEmpty() && value.isNotEmpty()) entries[name] = value
    }
    return buildString {
        for ((name, value) in entries) {
            append(name).append('/').append(value).append('/')
        }
    }
}
