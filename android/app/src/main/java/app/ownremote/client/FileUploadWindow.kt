package app.ownremote.client

internal class FileUploadWindow(private val size: Long, private val start: Long) {
    init { require(start in 0..size) }

    var acknowledged = start
        private set
    var sent = start
        private set

    val allSent get() = sent == size

    fun nextChunkSize(): Int {
        if (sent - acknowledged >= maxInFlightBytes) return 0
        return minOf(chunkSize.toLong(), size - sent).toInt()
    }

    fun markSent(bytes: Int) {
        require(bytes > 0 && bytes == nextChunkSize())
        sent += bytes
    }

    fun acknowledge(offset: Long): Boolean {
        if (offset <= acknowledged || offset > sent) return false
        if (offset != size && (offset - start) % chunkSize != 0L) return false
        acknowledged = offset
        return true
    }

    companion object {
        const val chunkSize = 32_768
        private const val maxInFlightBytes = 8L * chunkSize
    }
}
