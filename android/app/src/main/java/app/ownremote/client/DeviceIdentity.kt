package app.ownremote.client

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

private val base64Encoder = Base64.getUrlEncoder().withoutPadding()
private val base64Decoder = Base64.getUrlDecoder()
private val random = SecureRandom()

internal fun base64(bytes: ByteArray): String = base64Encoder.encodeToString(bytes)

internal fun fromBase64(value: String, maxBytes: Int): ByteArray {
    require(value.length <= (maxBytes * 4 + 2) / 3)
    require(value.all { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it in "-_" })
    val decoded = base64Decoder.decode(value)
    require(decoded.size <= maxBytes && base64(decoded) == value)
    return decoded
}

internal fun randomId(bytes: Int): String = base64(ByteArray(bytes).also(random::nextBytes))

internal fun randomInkRequest(): String {
    val digits = "0123456789abcdef"
    val bytes = ByteArray(16).also(random::nextBytes)
    return buildString(32) {
        for (byte in bytes) {
            val value = byte.toInt() and 255
            append(digits[value ushr 4])
            append(digits[value and 15])
        }
    }
}

internal fun signalText(from: String, to: String, kind: String, session: String, body: String): String =
    "uu-signal-v1\n$from\n$to\n$kind\n$session\n$body"

internal fun pairProof(secret: ByteArray, from: String, to: String, session: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(secret, "HmacSHA256"))
    return base64(mac.doFinal("uu-pair-v1\n$from\n$to\n$session".toByteArray(Charsets.UTF_8)))
}

internal fun proofsMatch(expected: String, actual: String): Boolean =
    MessageDigest.isEqual(expected.toByteArray(Charsets.US_ASCII), actual.toByteArray(Charsets.US_ASCII))

internal fun normalizePreferredDisplay(value: String?): String? =
    value?.trim()?.takeIf { it.isNotEmpty() && it.length <= 64 && it.none(Char::isISOControl) }

internal fun validWindowsPassword(value: String): Boolean = value.length in 1..128 && '\u0000' !in value

internal class DeviceIdentity(context: Context) {
    private val preferences = context.getSharedPreferences("device-identity", Context.MODE_PRIVATE)
    private val alias = "own-remote/device-wrapping/v1"
    private val keyStore by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }
    private val key by lazy {
        val seed = loadSeed()
        try {
            Ed25519PrivateKeyParameters(seed, 0)
        } finally {
            seed.fill(0)
        }
    }
    val id: String by lazy { base64(key.generatePublicKey().encoded) }

    init {
        // Serialize first-time provisioning before enrollment. Returning devices can unlock in parallel.
        if (!preferences.contains("seed")) id
    }

    fun sign(message: String): String {
        val bytes = message.toByteArray(Charsets.UTF_8)
        return base64(Ed25519Signer().run {
            init(true, key)
            update(bytes, 0, bytes.size)
            generateSignature()
        })
    }

    private fun contactNames(origin: String): JSONObject {
        val key = "contacts:$origin"
        val saved = preferences.getString(key, null)
        if (saved != null) return JSONObject(saved)

        val prefixes = listOf("peer:$origin:", "fav:$origin:")
        val ids = preferences.all.mapNotNull { (entry, value) ->
            if (value != true) null else prefixes.firstOrNull { entry.startsWith(it) }?.let(entry::removePrefix)
        }.toSet() + hiddenDevices(origin) + deviceGroups(origin).assignedPeers
        val oldKey = "device-list:$origin"
        val oldList = preferences.getString(oldKey, null)?.let {
            runCatching { JSONObject(it).optJSONArray("devices") }.getOrNull()
        }
        val contacts = JSONObject()
        for (peer in ids) {
            if (validContact(peer)) contacts.put(peer, defaultContactName(peer))
        }
        if (oldList != null) for (index in 0 until oldList.length()) {
            val entry = oldList.optJSONObject(index) ?: continue
            val peer = entry.optString("id")
            val label = entry.optString("name").filterNot(Char::isISOControl).trim().take(64)
            if (contacts.has(peer) && label.isNotEmpty()) contacts.put(peer, label)
        }
        preferences.edit().putString(key, contacts.toString()).remove(oldKey).apply()
        return contacts
    }

    fun localDeviceIds(origin: String): List<String> {
        val hidden = hiddenDevices(origin)
        return contactNames(origin).keys().asSequence().filter { it !in hidden }.take(2000).toList()
    }

    fun localDevices(origin: String, online: Set<String> = emptySet()): JSONObject {
        val names = contactNames(origin)
        val devices = JSONArray()
        names.keys().forEach { peer ->
            devices.put(JSONObject().put("id", peer).put("name", names.getString(peer)).put("online", peer in online))
        }
        return JSONObject().put("type", "devices").put("devices", devices)
    }

    fun saveContact(origin: String, peer: String, name: String): Boolean {
        val label = name.trim()
        require(validContact(peer))
        require(label.length in 1..64 && label.none(Char::isISOControl))
        val names = contactNames(origin)
        require(names.has(peer) || names.length() < 200)
        return preferences.edit().putString("contacts:$origin", names.put(peer, label).toString())
            .putStringSet("hidden-devices:$origin", hiddenDevices(origin) - peer).commit()
    }

    fun validContact(peer: String): Boolean =
        peer != id && runCatching { fromBase64(peer, 32).size == 32 }.getOrDefault(false)

    private fun defaultContactName(peer: String) = "设备 · ${peer.takeLast(8)}"

    fun isTrusted(origin: String, peer: String): Boolean =
        preferences.getBoolean("peer:$origin:$peer", false)

    fun quickPermissions(origin: String, peer: String): SessionPermissions? =
        if (isTrusted(origin, peer)) {
            SessionPermissions.decode(preferences.getInt(reconnectKey(origin, peer), -1))
        } else null

    fun windowsPassword(origin: String, peer: String): String? {
        if (quickPermissions(origin, peer)?.input != true) return null
        val name = "windows-password:$origin:$peer"
        return runCatching {
            val encoded = fromBase64(preferences.getString(name, null) ?: return null, 600)
            require(encoded.size in 29..600)
            val wrappingKey = keyStore.getKey(alias, null) as SecretKey
            val decoder = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, wrappingKey, GCMParameterSpec(128, encoded.copyOfRange(0, 12)))
                updateAAD(name.toByteArray(Charsets.UTF_8))
            }
            val plain = decoder.doFinal(encoded, 12, encoded.size - 12)
            try { plain.toString(Charsets.UTF_8).takeIf(::validWindowsPassword) }
            finally { plain.fill(0) }
        }.getOrNull()
    }

    fun saveWindowsPassword(origin: String, peer: String, password: String?): Boolean {
        val name = "windows-password:$origin:$peer"
        if (password == null) return preferences.edit().remove(name).commit()
        if (quickPermissions(origin, peer)?.input != true || !validWindowsPassword(password)) return false
        return runCatching {
            val encoder = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.ENCRYPT_MODE, keyStore.getKey(alias, null) as SecretKey)
                updateAAD(name.toByteArray(Charsets.UTF_8))
            }
            val plain = password.toByteArray(Charsets.UTF_8)
            try { preferences.edit().putString(name, base64(encoder.iv + encoder.doFinal(plain))).commit() }
            finally { plain.fill(0) }
        }.getOrDefault(false)
    }

    fun requiresFreshCode(origin: String, peer: String): Boolean =
        !isTrusted(origin, peer) || preferences.getInt(reconnectKey(origin, peer), -1) == 0

    fun allowsStandaloneFiles(origin: String, peer: String): Boolean {
        val ordinary = quickPermissions(origin, peer) ?: return false
        val authorized = SessionPermissions.decode(preferences.getInt(authorizedKey(origin, peer), -1))
        return (authorized ?: ordinary).files
    }

    fun trust(origin: String, peer: String, remembered: Boolean?, granted: SessionPermissions,
              authorizedPermissions: SessionPermissions? = null, preserveQuickPermissions: Boolean = false) {
        val changes = preferences.edit().putBoolean("peer:$origin:$peer", true)
        val key = reconnectKey(origin, peer)
        val previous = preferences.getInt(key, -1)
        val saved = if (preserveQuickPermissions && remembered == true) SessionPermissions.decode(previous) else null
        val next = saved?.let { rememberedViewingDefault(it, authorizedPermissions).encode() }
            ?: verifiedReconnectMask(previous, remembered, granted)
        if (next < 0) changes.remove(key) else changes.putInt(key, next)
        val authorized = authorizedKey(origin, peer)
        if (remembered != true || (authorizedPermissions ?: granted).input == false) changes.remove("windows-password:$origin:$peer")
        when {
            remembered != true -> changes.remove(authorized)
            authorizedPermissions != null -> changes.putInt(authorized, authorizedPermissions.encode())
            saved == null -> changes.putInt(authorized, granted.encode())
        }
        check(changes.commit())
    }

    fun hiddenDevices(origin: String): Set<String> =
        preferences.getStringSet("hidden-devices:$origin", emptySet()).orEmpty()

    fun restoreDevice(origin: String, peer: String): Boolean =
        preferences.edit().putStringSet("hidden-devices:$origin", hiddenDevices(origin) - peer).commit()

    fun forget(origin: String, peer: String, hideFromList: Boolean = false) {
        val changes = preferences.edit().remove("peer:$origin:$peer").remove(reconnectKey(origin, peer))
            .remove(authorizedKey(origin, peer)).remove(preferredDisplayKey(origin, peer)).remove("windows-password:$origin:$peer")
        if (hideFromList) changes.putStringSet("hidden-devices:$origin", hiddenDevices(origin) + peer)
        check(changes.commit())
    }

    fun forgetFileAuthorization(origin: String, peer: String) {
        val ordinary = quickPermissions(origin, peer) ?: return
        val authorized = SessionPermissions.decode(preferences.getInt(authorizedKey(origin, peer), -1)) ?: ordinary
        check(preferences.edit()
            .putInt(reconnectKey(origin, peer), ordinary.copy(files = false).encode())
            .putInt(authorizedKey(origin, peer), authorized.copy(files = false).encode())
            .commit())
    }

    fun savedMac(origin: String, peer: String): String? =
        WakeOnLan.normalizeMac(preferences.getString("mac:$origin:$peer", null))

    fun saveMac(origin: String, peer: String, mac: String?) {
        val normalized = WakeOnLan.normalizeMac(mac)
        val edit = preferences.edit()
        if (normalized == null) edit.remove("mac:$origin:$peer") else edit.putString("mac:$origin:$peer", normalized)
        edit.apply()
    }

    fun isFavorite(origin: String, peer: String): Boolean =
        preferences.getBoolean("fav:$origin:$peer", false)

    fun setFavorite(origin: String, peer: String, favorite: Boolean) {
        preferences.edit().putBoolean("fav:$origin:$peer", favorite).apply()
    }

    fun deviceGroups(origin: String): DeviceGroups =
        DeviceGroups.decode(preferences.getStringSet("groups:$origin", emptySet()).orEmpty())

    fun saveDeviceGroups(origin: String, groups: DeviceGroups) {
        preferences.edit().putStringSet("groups:$origin", groups.encode()).apply()
    }

    fun lastConnectedAt(origin: String, peer: String): Long =
        preferences.getLong("recent:$origin:$peer", 0L)

    fun markConnected(origin: String, peer: String) {
        preferences.edit().putLong("recent:$origin:$peer", System.currentTimeMillis()).apply()
    }

    fun savedQuality(origin: String, peer: String): VideoQuality =
        VideoQuality.decodePreference(preferences.getString("quality:$origin:$peer", null)) ?: VideoQuality()

    fun saveQuality(origin: String, peer: String, quality: VideoQuality) {
        val key = "quality:$origin:$peer"
        val changes = preferences.edit()
        if (quality == VideoQuality()) changes.remove(key) else changes.putString(key, quality.encodePreference())
        changes.apply()
    }

    fun savedPreferredDisplay(origin: String, peer: String): String? =
        normalizePreferredDisplay(preferences.getString(preferredDisplayKey(origin, peer), null))

    fun savePreferredDisplay(origin: String, peer: String, displayId: String?) {
        val key = preferredDisplayKey(origin, peer)
        val normalized = normalizePreferredDisplay(displayId)
        val changes = preferences.edit()
        if (normalized == null) changes.remove(key) else changes.putString(key, normalized)
        changes.apply()
    }

    fun savedAudioMode(origin: String, peer: String): AudioMode = AudioMode.fromFlags(
        preferences.getBoolean("low-latency:$origin:$peer", false),
        preferences.getBoolean("separate-audio:$origin:$peer", false),
    )

    fun saveAudioMode(origin: String, peer: String, audioMode: AudioMode): Boolean {
        val changes = preferences.edit()
            .putBoolean("low-latency:$origin:$peer", audioMode == AudioMode.SILENT)
            .putBoolean("separate-audio:$origin:$peer", audioMode == AudioMode.SEPARATE)
        return changes.commit()
    }

    fun savedPhysicalKeyMap(origin: String, peer: String): Map<String, String> =
        parsePhysicalKeyMap(preferences.getStringSet("keyboard-map:$origin:$peer", emptySet()).orEmpty())

    fun savePhysicalKeyMap(origin: String, peer: String, map: Map<String, String>): Boolean {
        val serialized = map.map { (source, target) -> "$source>$target" }.toSet()
        if (parsePhysicalKeyMap(serialized) != map) return false
        val key = "keyboard-map:$origin:$peer"
        val changes = preferences.edit()
        if (map.isEmpty()) changes.remove(key) else changes.putStringSet(key, serialized)
        return changes.commit()
    }

    fun savedGameLayout(origin: String, peer: String, landscape: Boolean): List<GameControl> =
        GameLayout.decode(preferences.getString(gameLayoutKey(origin, peer, landscape), null))
            ?: GameLayout.defaults(landscape)

    fun saveGameLayout(origin: String, peer: String, landscape: Boolean, controls: List<GameControl>) {
        val key = gameLayoutKey(origin, peer, landscape)
        val changes = preferences.edit()
        if (controls == GameLayout.defaults(landscape)) changes.remove(key)
        else changes.putString(key, GameLayout.encode(controls))
        check(changes.commit())
    }

    fun savedSignalProxy(): SignalProxyConfig =
        SignalProxyConfig.fromJson(preferences.getString("signal-proxy", null))

    fun saveSignalProxy(config: SignalProxyConfig) {
        require(config.valid())
        val edit = preferences.edit()
        if (config.mode == SignalProxyMode.DIRECT) edit.remove("signal-proxy")
        else edit.putString("signal-proxy", config.toJson().toString())
        check(edit.commit())
    }

    private fun gameLayoutKey(origin: String, peer: String, landscape: Boolean): String {
        val orientation = if (landscape) "landscape" else "portrait"
        return "game-layout:$orientation:$origin:$peer"
    }

    private fun reconnectKey(origin: String, peer: String) = "reconnect:$origin:$peer"
    private fun authorizedKey(origin: String, peer: String) = "authorized:$origin:$peer"
    private fun preferredDisplayKey(origin: String, peer: String) = "preferred-display:$origin:$peer"

    private fun loadSeed(): ByteArray {
        val encrypted = preferences.getString("seed", null)
        if (encrypted != null) {
            val wrappingKey = keyStore.getKey(alias, null) as? SecretKey
                ?: error("设备密钥已不可用")
            val encoded = fromBase64(encrypted, 60)
            require(encoded.size == 60)
            return Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, wrappingKey, GCMParameterSpec(128, encoded.copyOfRange(0, 12)))
                doFinal(encoded, 12, encoded.size - 12)
            }
        }
        val wrappingKey = (keyStore.getKey(alias, null) as? SecretKey)
            ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(
                    KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                        .setKeySize(256)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build()
                )
                generateKey()
            }
        val fresh = ByteArray(32).also(random::nextBytes)
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, wrappingKey) }
            val encoded = base64(cipher.iv + cipher.doFinal(fresh))
            check(preferences.edit().putString("seed", encoded).commit())
            return fresh
        } catch (error: Exception) {
            fresh.fill(0)
            throw error
        }
    }

    companion object {
        fun verify(peer: String, message: String, signature: String): Boolean = runCatching {
            val publicKey = fromBase64(peer, 32)
            val sig = fromBase64(signature, 64)
            require(publicKey.size == 32 && sig.size == 64)
            val bytes = message.toByteArray(Charsets.UTF_8)
            Ed25519Signer().run {
                init(false, Ed25519PublicKeyParameters(publicKey, 0))
                update(bytes, 0, bytes.size)
                verifySignature(sig)
            }
        }.getOrDefault(false)
    }
}
