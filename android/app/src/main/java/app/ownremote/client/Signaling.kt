package app.ownremote.client

import android.os.Handler
import android.os.Looper
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.net.ProtocolException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

internal fun parseOrigin(value: String): String {
    val url = value.trim().toHttpUrl()
    require(url.isHttps && url.username.isEmpty() && url.password.isEmpty())
    require(url.encodedPath == "/" && url.query == null && url.fragment == null)
    return url.toString().removeSuffix("/")
}

internal class Signaling(
    private val identity: DeviceIdentity,
    private val onEvent: (JSONObject) -> Unit,
    private val onClosed: (recoverable: Boolean) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private var client = lazy { buildHttpClient(identity.savedSignalProxy()) }
    private val http get() = client.value
    private var startupGeneration = 0L

    // Warm TLS/provider initialization off the UI thread. Only the current origin may open a socket.
    fun connectAtStartup(origin: String, executor: java.util.concurrent.Executor) {
        val generation = ++startupGeneration
        val initialClient = client
        executor.execute {
            runCatching {
                openSocket(origin, initialClient.value, generation)
            }.onFailure {
                main.post { if (generation == startupGeneration) onClosed(false) }
            }
        }
    }

    @Volatile private var socket: WebSocket? = null
    var fastSignaling = false
        private set
    var ready = false
        private set

    private fun buildHttpClient(config: SignalProxyConfig): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .pingInterval(15, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
        return SignalProxyRouting.applyTo(builder, config).first.build()
    }

    @Synchronized fun updateProxy(config: SignalProxyConfig) {
        val old = client
        val replacement = buildHttpClient(config)
        startupGeneration++
        client = lazyOf(replacement)
        if (old.isInitialized()) old.value.connectionPool.evictAll()
    }

    fun connect(origin: String) {
        stop()
        openSocket(origin, http, startupGeneration)
    }

    private fun openSocket(origin: String, transport: OkHttpClient, generation: Long) {
        val endpoint = parseOrigin(origin)
        val request = Request.Builder().url(endpoint + "/v1/ws").build()
        // Authenticate on the socket reader while the activity builds its first device cards.
        val presence = presenceRequest(origin).toString()
        val listener = object : WebSocketListener() {
            private var authStarted: Long? = null

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > 96 * 1024) {
                    webSocket.close(1009, "message too large")
                    return
                }
                val receivedAt = android.os.SystemClock.elapsedRealtime()
                try {
                    val event = JSONObject(text)
                    val type = event.getString("type")
                    if (type == "challenge") {
                        check(authStarted == null)
                        val nonce = event.getString("nonce")
                        require(fromBase64(nonce, 64).size in 16..64)
                        val auth = JSONObject().put("type", "auth").put("id", identity.id)
                            .put("signature", identity.sign("uu-auth-v1\n$nonce"))
                        authStarted = android.os.SystemClock.elapsedRealtime()
                        check(webSocket.send(auth.toString()))
                        check(webSocket.send(presence))
                        return
                    }
                    val started = authStarted
                    main.post {
                        if (!isCurrent(webSocket)) return@post
                        try {
                            if (type == "ready") {
                                check(started != null && !ready)
                                fastSignaling = receivedAt - started in 0L until 100L
                                ready = true
                            }
                            if (ready || type == "error") onEvent(event)
                        } catch (_: Exception) {
                            webSocket.close(1008, "invalid message")
                        }
                    }
                } catch (_: Exception) {
                    webSocket.close(1008, "invalid message")
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                disconnected(webSocket, code == 1012 || code == 1013)
            }

            override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                val recoverable = error is IOException && error !is SSLException && error !is ProtocolException &&
                    (response == null || response.code in setOf(502, 503, 504))
                response?.close()
                disconnected(webSocket, recoverable)
            }
        }
        synchronized(this) {
            if (generation == startupGeneration) socket = transport.newWebSocket(request, listener)
        }
    }

    @Synchronized private fun isCurrent(candidate: WebSocket) = socket === candidate

    private fun disconnected(webSocket: WebSocket, recoverable: Boolean) {
        main.post {
            if (!isCurrent(webSocket)) return@post
            socket = null
            ready = false
            onClosed(recoverable)
        }
    }

    fun enroll(origin: String, token: String, result: (Boolean) -> Unit): Call {
        val endpoint = parseOrigin(origin)
        val requestBody = JSONObject().put("id", identity.id).put("name", "设备").put("token", token)
        val request = Request.Builder().url(endpoint + "/v1/enroll")
            .post(requestBody.toString().toRequestBody("application/json".toMediaType())).build()
        return http.newCall(request).also { call ->
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, error: IOException) {
                    main.post { if (!call.isCanceled()) result(false) }
                }

                override fun onResponse(call: Call, response: Response) {
                    val success = response.use { it.isSuccessful }
                    main.post { if (!call.isCanceled()) result(success) }
                }
            })
        }
    }

    private fun presenceRequest(origin: String) =
        JSONObject().put("type", "list").put("peers", org.json.JSONArray(identity.localDeviceIds(origin)))

    fun requestPresence(origin: String): Boolean = send(presenceRequest(origin))

    fun send(value: JSONObject): Boolean = socket?.send(value.toString()) == true

    fun relay(peer: String, kind: String, session: String, body: JSONObject): Boolean {
        require(ready)
        val encoded = base64(body.toString().toByteArray(Charsets.UTF_8))
        val message = JSONObject().put("kind", kind).put("session", session).put("body", encoded)
            .put("signature", identity.sign(signalText(identity.id, peer, kind, session, encoded)))
        return send(JSONObject().put("type", "send").put("to", peer).put("message", message))
    }

    @Synchronized fun stop() {
        startupGeneration++
        val current = socket
        socket = null
        ready = false
        current?.close(1000, null)
    }

    fun shutDown() {
        stop()
        if (client.isInitialized()) {
            http.dispatcher.cancelAll()
            http.connectionPool.evictAll()
        }
    }
}
