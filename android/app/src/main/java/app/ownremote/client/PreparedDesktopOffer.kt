package app.ownremote.client

import android.os.Handler
import org.webrtc.CandidatePairChangeEvent
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

internal data class DesktopOfferTarget(val origin: String, val peer: String, val silent: Boolean)

internal fun directPeerConfiguration(origin: String, relay: PeerConnection.IceServer? = null) = PeerConnection.RTCConfiguration(
    if (relay == null) stunUrls(origin).map { PeerConnection.IceServer.builder(it).createIceServer() } else listOf(relay),
).apply {
    sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
    bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
    rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
    tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED
    if (relay != null) iceTransportsType = PeerConnection.IceTransportsType.RELAY
    continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
    audioJitterBufferFastAccelerate = true
}

internal fun PeerConnection.createDesktopInput(silent: Boolean): DataChannel {
    val receiveOnly = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY)
    addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, receiveOnly)
    if (!silent) addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, receiveOnly)
    return createDataChannel("input", DataChannel.Init()) ?: error("无法创建远程输入通道")
}

/** Prepares an offer in the device list. Setting it locally and contacting the peer require an explicit connection. */
internal class PreparedDesktopOffer private constructor(
    val target: DesktopOfferTarget,
    private val events: DeferredPeerObserver,
    private val connection: PeerConnection,
    val input: DataChannel,
) {
    var description: SessionDescription? = null
        private set
    private var discarded = false

    fun bind(observer: PeerConnection.Observer): PeerConnection {
        check(!discarded && description != null && events.delegate == null)
        events.delegate = observer
        return connection
    }

    fun discard() {
        if (discarded) return
        discarded = true
        events.delegate = null
        input.close()
        input.dispose()
        connection.close()
        connection.dispose()
    }

    companion object {
        fun create(factory: PeerConnectionFactory, main: Handler, target: DesktopOfferTarget,
                   onFailure: (PreparedDesktopOffer) -> Unit): PreparedDesktopOffer {
            val events = DeferredPeerObserver()
            val connection = checkNotNull(factory.createPeerConnection(directPeerConfiguration(target.origin), events))
            val input = try {
                connection.createDesktopInput(target.silent)
            } catch (error: Exception) {
                connection.close()
                connection.dispose()
                throw error
            }
            val prepared = PreparedDesktopOffer(target, events, connection, input)
            try {
                connection.createOffer(object : SdpObserver {
                    override fun onCreateSuccess(description: SessionDescription) {
                        main.post { if (!prepared.discarded) prepared.description = description }
                    }

                    override fun onCreateFailure(error: String) {
                        main.post { if (!prepared.discarded) onFailure(prepared) }
                    }

                    override fun onSetSuccess() = Unit
                    override fun onSetFailure(error: String) = Unit
                }, MediaConstraints())
            } catch (error: Exception) {
                prepared.discard()
                throw error
            }
            return prepared
        }
    }
}

private class DeferredPeerObserver : PeerConnection.Observer {
    @Volatile var delegate: PeerConnection.Observer? = null

    override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
    override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
    override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
    override fun onAddStream(stream: MediaStream) = Unit
    override fun onRemoveStream(stream: MediaStream) = Unit
    override fun onRenegotiationNeeded() = Unit
    override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) { delegate?.onIceConnectionChange(state) }
    override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) { delegate?.onIceGatheringChange(state) }
    override fun onIceCandidate(candidate: IceCandidate) { delegate?.onIceCandidate(candidate) }
    override fun onSelectedCandidatePairChanged(event: CandidatePairChangeEvent) { delegate?.onSelectedCandidatePairChanged(event) }
    override fun onDataChannel(channel: DataChannel) { delegate?.onDataChannel(channel) }
    override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) { delegate?.onAddTrack(receiver, streams) }
    override fun onTrack(transceiver: RtpTransceiver) { delegate?.onTrack(transceiver) }
}
