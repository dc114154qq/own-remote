package app.ownremote.client

import okhttp3.Authenticator
import okhttp3.Credentials
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.Route
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.ProxySelector
import java.net.URI
import java.util.concurrent.TimeUnit

internal enum class SignalProxyMode(val wire: String, val label: String) {
    DIRECT("direct", "不使用代理"),
    SYSTEM("system", "系统代理"),
    MANUAL("manual", "手动设置");

    companion object {
        fun fromWire(value: String?) = entries.firstOrNull { it.wire == value } ?: DIRECT
    }
}

internal data class SignalProxyConfig(
    val mode: SignalProxyMode = SignalProxyMode.DIRECT,
    val protocol: String = "http",
    val host: String = "",
    val port: Int = 0,
    val username: String = "",
    val password: String = "",
) {
    fun valid(): Boolean = when (mode) {
        SignalProxyMode.DIRECT, SignalProxyMode.SYSTEM -> true
        SignalProxyMode.MANUAL -> protocol in setOf("http", "socks5") &&
            validProxyHost(host) && port in 1..65535 &&
            username.length <= 255 && password.length <= 255 &&
            username.none { it.code < 32 || it == ':' } && password.none { it.code < 32 } &&
            (password.isEmpty() || username.isNotEmpty())
    }

    fun toJson(): JSONObject = JSONObject().put("mode", mode.wire).also { obj ->
        if (mode == SignalProxyMode.MANUAL) {
            obj.put("protocol", protocol).put("host", host).put("port", port)
                .put("username", username).put("password", password)
        }
    }

    companion object {
        private val labelPattern = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

        fun validProxyHost(value: String): Boolean {
            if (value.isEmpty() || value.length > 255 || value.trim() != value) return false
            val bare = if (value.startsWith("[") && value.endsWith("]")) value.substring(1, value.length - 1) else value
            if ('%' in bare || bare.any { it.isWhitespace() || it in "@/?#\\" }) return false
            if (':' in bare) return runCatching { InetAddress.getByName(bare) }.isSuccess
            val parts = bare.lowercase().split('.')
            return bare.length <= 253 && parts.all { labelPattern.matches(it) }
        }

        fun fromJson(raw: String?): SignalProxyConfig {
            if (raw.isNullOrBlank()) return SignalProxyConfig()
            val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return SignalProxyConfig()
            val mode = SignalProxyMode.fromWire(obj.optString("mode"))
            if (mode != SignalProxyMode.MANUAL) return SignalProxyConfig(mode = mode)
            val parsed = SignalProxyConfig(
                mode = mode,
                protocol = obj.optString("protocol", "http").lowercase(),
                host = obj.optString("host", "").trim(),
                port = obj.optInt("port", 0),
                username = obj.optString("username", ""),
                password = obj.optString("password", ""),
            )
            return if (parsed.valid()) parsed else SignalProxyConfig()
        }
    }
}

internal object SignalProxyRouting {
    @Volatile private var manualSocksTarget: Triple<String, Int, PasswordAuthentication>? = null
    @Volatile private var authenticatorInstalled = false

    @Synchronized
    private fun ensureSocksAuthenticator() {
        if (authenticatorInstalled) return
        authenticatorInstalled = true
        java.net.Authenticator.setDefault(object : java.net.Authenticator() {
            override fun getPasswordAuthentication(): PasswordAuthentication? {
                val active = manualSocksTarget ?: return null
                val matchHost = requestingHost.equals(active.first, ignoreCase = true) ||
                    requestingSite?.hostAddress.equals(active.first, ignoreCase = true)
                return if (matchHost && requestingPort == active.second) active.third else null
            }
        })
    }

    fun applyTo(builder: OkHttpClient.Builder, config: SignalProxyConfig, origin: String? = null): Pair<OkHttpClient.Builder, String> {
        return when (config.mode) {
            SignalProxyMode.DIRECT -> {
                manualSocksTarget = null
                builder.proxy(Proxy.NO_PROXY) to "direct"
            }
            SignalProxyMode.SYSTEM -> {
                manualSocksTarget = null
                val selector = ProxySelector.getDefault()
                val route = runCatching {
                    val proxies = origin?.let { selector?.select(URI(it)) }
                    val first = proxies?.firstOrNull()
                    when (first?.type()) {
                        Proxy.Type.HTTP -> "HTTP"
                        Proxy.Type.SOCKS -> "SOCKS"
                        else -> "direct"
                    }
                }.getOrDefault("direct")
                builder.proxySelector(selector ?: ProxySelector.getDefault()) to route
            }
            SignalProxyMode.MANUAL -> {
                val type = if (config.protocol == "socks5") Proxy.Type.SOCKS else Proxy.Type.HTTP
                val proxy = Proxy(type, InetSocketAddress.createUnresolved(config.host, config.port))
                builder.proxy(proxy)
                if (config.username.isNotEmpty()) {
                    if (type == Proxy.Type.HTTP) {
                        manualSocksTarget = null
                        val cred = Credentials.basic(config.username, config.password)
                        builder.proxyAuthenticator(object : Authenticator {
                            override fun authenticate(route: Route?, response: Response): Request? {
                                if (response.request.header("Proxy-Authorization") != null) return null
                                return response.request.newBuilder().header("Proxy-Authorization", cred).build()
                            }
                        })
                    } else {
                        ensureSocksAuthenticator()
                        manualSocksTarget = Triple(config.host, config.port,
                            PasswordAuthentication(config.username, config.password.toCharArray()))
                    }
                } else {
                    manualSocksTarget = null
                }
                builder to if (type == Proxy.Type.SOCKS) "SOCKS" else "HTTP"
            }
        }
    }

    fun testHealth(origin: String, config: SignalProxyConfig): Pair<Boolean, String> {
        val endpoint = parseOrigin(origin)
        val base = OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(6, TimeUnit.SECONDS)
            .writeTimeout(6, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
        val (configured, route) = applyTo(base, config, endpoint)
        val client = configured.build()
        return try {
            val req = Request.Builder().url("$endpoint/healthz").get().build()
            client.newCall(req).execute().use { resp -> (resp.code == 200) to route }
        } catch (_: Exception) {
            false to route
        } finally {
            client.connectionPool.evictAll()
        }
    }
}
