package app.ownremote.client

internal class NetworkIceHandoff(private val previousPair: String, val networkHandle: Long) {
    private var answeredAt: Long? = null
    private var oldPairBytes: Long? = null
    private var oldPairResponses: Long? = null

    fun answered(now: Long) {
        answeredAt = now
    }

    fun ready(
        pair: String,
        bytesReceived: Long?,
        now: Long,
        idleFileResponses: Long? = null,
        idleFileChannelOpen: Boolean = false,
    ): Boolean {
        val answerTime = answeredAt ?: return false
        if (pair != previousPair) {
            // Idle file sessions can have a succeeded direct pair and an open channel with no payload.
            return (bytesReceived ?: 0L) > 0L || (idleFileResponses ?: 0L) > 0L || idleFileChannelOpen
        }
        val previousBytes = oldPairBytes
        val previousResponses = oldPairResponses
        if (bytesReceived != null) oldPairBytes = bytesReceived
        if (idleFileResponses != null) oldPairResponses = idleFileResponses
        // A healthy old transport can remain selected when the network comes back
        // before ICE nominates a new pair. Require traffic after the new answer.
        val payloadAdvanced = bytesReceived != null && previousBytes != null && bytesReceived > previousBytes
        val responsesAdvanced = idleFileResponses != null && previousResponses != null && idleFileResponses > previousResponses
        return now - answerTime >= 3_500 && (payloadAdvanced || responsesAdvanced)
    }
}
