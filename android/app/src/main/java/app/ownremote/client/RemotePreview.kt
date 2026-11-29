package app.ownremote.client

import java.io.File
import java.nio.file.Files
import java.util.UUID

internal object RemotePreviewCache {
    private const val directoryName = "remote-previews"
    private val previewFile = Regex("preview-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.part")
    private var startupClean: Boolean? = null

    fun directory(cache: File) = File(cache, directoryName)

    fun newFile(directory: File) = File(directory, "preview-${UUID.randomUUID()}.part")

    @Synchronized
    fun sweepOnce(cache: File): Boolean {
        startupClean?.let { return it }
        return runCatching { removeAbandoned(cache) }.getOrDefault(false).also { startupClean = it }
    }

    internal fun removeAbandoned(cache: File): Boolean {
        val directory = directory(cache)
        val directoryPath = directory.toPath()
        if (Files.isSymbolicLink(directoryPath)) return false
        if (!directory.exists()) return true
        val entries = directory.listFiles() ?: return false
        var success = true
        for (entry in entries) {
            if (!previewFile.matches(entry.name) || !entry.isFile && !Files.isSymbolicLink(entry.toPath())) continue
            val removed = runCatching { Files.deleteIfExists(entry.toPath()) }.isSuccess
            success = removed && success
        }
        return success
    }
}

internal fun previewImageSample(width: Int, height: Int): Int? {
    if (width !in 1..16_384 || height !in 1..16_384 || width.toLong() * height > 67_108_864L) return null
    var sample = 1
    while ((width + sample - 1) / sample > 2048 || (height + sample - 1) / sample > 2048) sample *= 2
    return sample
}

internal fun isPreviewVideoContainer(prefix: ByteArray): Boolean {
    if (prefix.size < 8) return false
    if (prefix[0] == 0x1a.toByte() && prefix[1] == 0x45.toByte() &&
        prefix[2] == 0xdf.toByte() && prefix[3] == 0xa3.toByte()) return true
    val firstBox = prefix.copyOfRange(4, 8).toString(Charsets.US_ASCII)
    val size = prefix.take(4).fold(0L) { value, byte -> (value shl 8) or (byte.toLong() and 255L) }
    return firstBox in setOf("ftyp", "moov", "mdat", "free", "wide") &&
        (size in 8..1_073_741_824L || size == 1L && prefix.size >= 16)
}

internal sealed interface RemotePreviewUpdate {
    data class Progress(val message: String) : RemotePreviewUpdate
    data class Ready(val file: File) : RemotePreviewUpdate
    data class Failed(val message: String) : RemotePreviewUpdate
    data object Revoked : RemotePreviewUpdate
}
