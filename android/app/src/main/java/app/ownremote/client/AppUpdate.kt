package app.ownremote.client

import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

private const val repository = "dc114154qq/own-remote"
private const val metadataLimit = 2L * 1024 * 1024
private const val apkLimit = 128L * 1024 * 1024
private val stableVersion = Regex("(?:0|[1-9]\\d{0,5})\\.(?:0|[1-9]\\d{0,5})\\.(?:0|[1-9]\\d{0,5})")
private val digestPattern = Regex("sha256:[a-fA-F0-9]{64}")
private val releaseHosts = setOf("github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com")

internal data class AndroidRelease(val version: String, val url: String, val size: Long, val sha256: String)

internal fun androidReleaseOffer(metadata: JSONObject, current: String): AndroidRelease? {
    val tag = metadata.optString("tag_name")
    val version = tag.removePrefix("v")
    if (!tag.startsWith("v") || !stableVersion.matches(version) || !stableVersion.matches(current) ||
        metadata.opt("draft") != false || metadata.opt("prerelease") != false) {
        throw IOException("更新信息格式无效")
    }
    val present = current.split('.').map(String::toInt)
    val newest = version.split('.').map(String::toInt)
    val changed = newest.indices.firstOrNull { newest[it] != present[it] }
    if (changed == null || newest[changed] < present[changed]) return null

    val filename = "Own-Remote-$version-android-arm64.apk"
    val url = "https://github.com/$repository/releases/download/$tag/$filename"
    val assets = metadata.optJSONArray("assets")
    val asset = (0 until (assets?.length() ?: 0)).asSequence().mapNotNull { assets?.optJSONObject(it) }
        .firstOrNull { it.opt("name") == filename }
    val size = (asset?.opt("size") as? Number)?.toLong() ?: 0
    val digest = asset?.optString("digest").orEmpty()
    if (asset?.opt("state") != "uploaded" || asset.opt("browser_download_url") != url ||
        size !in 1..apkLimit || !digestPattern.matches(digest)) {
        throw IOException("新版本没有可校验的 Android 安装包")
    }
    return AndroidRelease(version, url, size, digest.substring(7).lowercase())
}

internal class AndroidAppUpdate {
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(12, TimeUnit.SECONDS).build()
    private val downloads = client.newBuilder().callTimeout(10, TimeUnit.MINUTES).build()

    fun check(current: String): AndroidRelease? {
        val request = Request.Builder().url("https://api.github.com/repos/$repository/releases/latest")
            .header("Accept", "application/vnd.github+json").build()
        return client.newCall(request).execute().use { response ->
            val source = response.body?.source()
            if (!response.isSuccessful || source == null) throw IOException("GitHub 更新服务暂时不可用")
            if (source.request(metadataLimit + 1)) throw IOException("更新信息超过大小限制")
            androidReleaseOffer(JSONObject(source.readUtf8()), current)
        }
    }

    fun download(release: AndroidRelease, file: File) {
        require(file.createNewFile())
        try {
            downloadInto(release, file)
        } catch (e: Exception) {
            file.delete()
            throw e
        }
    }

    private fun downloadInto(release: AndroidRelease, file: File) {
        var request = Request.Builder().url(release.url).build()
        for (hop in 0..4) {
            val url = request.url
            if (!url.isHttps || url.port != 443 || url.encodedUsername.isNotEmpty() || url.encodedPassword.isNotEmpty() ||
                url.host !in releaseHosts) throw IOException("更新包的下载地址无效")
            downloads.newCall(request).execute().use { response ->
                if (response.code in setOf(301, 302, 303, 307, 308)) {
                    val next = response.header("Location")?.let(url::resolve)
                        ?: throw IOException("更新包的下载地址无效")
                    request = Request.Builder().url(next).build()
                    return@use
                }
                val source = response.body ?: throw IOException("无法下载 Android 更新包")
                if (!response.isSuccessful) throw IOException("无法下载 Android 更新包")
                var received = 0L
                val hash = MessageDigest.getInstance("SHA-256")
                source.byteStream().use { input ->
                    file.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            received += count
                            if (received > release.size) throw IOException("更新包大小与发行信息不一致")
                            hash.update(buffer, 0, count)
                            output.write(buffer, 0, count)
                        }
                    }
                }
                val actual = hash.digest().joinToString("") { "%02x".format(it.toInt() and 255) }
                if (received != release.size || actual != release.sha256) throw IOException("更新包 SHA-256 校验失败")
                return
            }
        }
        throw IOException("更新包重定向次数过多")
    }

    fun cancel() = client.dispatcher.cancelAll()
}
