package app.ownremote.client

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer

internal const val clipboardImageMaxBytes = 2 * 1024 * 1024
internal const val clipboardImageMaxBase64 = (clipboardImageMaxBytes + 2) / 3 * 4
internal const val clipboardImageMaxDimension = 2048
private const val clipboardImageMaxPixels = 4_000_000
internal const val clipboardImageChunkSize = 32_768

internal data class ClipboardPng(val bytes: ByteArray, val width: Int, val height: Int)

private val pngSignature = byteArrayOf(-119, 80, 78, 71, 13, 10, 26, 10)

private fun supportedDimensions(width: Int, height: Int) =
    width in 1..clipboardImageMaxDimension && height in 1..clipboardImageMaxDimension &&
        width * height <= clipboardImageMaxPixels

internal fun clipboardPngDimensions(bytes: ByteArray): Pair<Int, Int>? {
    if (bytes.size !in 45..clipboardImageMaxBytes || !pngSignature.indices.all { bytes[it] == pngSignature[it] }) return null
    val header = ByteBuffer.wrap(bytes, 8, 16)
    if (header.int != 13 || header.int != 0x49484452) return null
    val width = header.int
    val height = header.int
    return if (supportedDimensions(width, height)) width to height else null
}

internal fun readClipboardImageBytes(input: InputStream): ByteArray {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(32_768)
    while (true) {
        val count = input.read(buffer)
        if (count < 0) return output.toByteArray()
        check(count > 0 && output.size() + count <= clipboardImageMaxBytes)
        output.write(buffer, 0, count)
    }
}

internal fun normalizeClipboardImage(bytes: ByteArray, requirePng: Boolean): ClipboardPng {
    val declared = if (requirePng) checkNotNull(clipboardPngDimensions(bytes)) else null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    val width = bounds.outWidth
    val height = bounds.outHeight
    check(supportedDimensions(width, height))
    check(declared == null || (declared.first == width && declared.second == height && bounds.outMimeType == "image/png"))
    val bitmap = checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size))
    try {
        check(bitmap.width == width && bitmap.height == height)
        val result = ByteArrayOutputStream()
        val limited = object : OutputStream() {
            override fun write(value: Int) {
                check(result.size() < clipboardImageMaxBytes)
                result.write(value)
            }

            override fun write(buffer: ByteArray, offset: Int, count: Int) {
                check(count <= clipboardImageMaxBytes - result.size())
                result.write(buffer, offset, count)
            }
        }
        check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, limited))
        val png = result.toByteArray()
        check(clipboardPngDimensions(png) == (width to height))
        return ClipboardPng(png, width, height)
    } finally {
        bitmap.recycle()
    }
}
