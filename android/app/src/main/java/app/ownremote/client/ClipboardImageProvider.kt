package app.ownremote.client

import android.content.ClipData
import android.content.ClipDescription
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.PersistableBundle
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

class ClipboardImageProvider : ContentProvider() {
    override fun onCreate() = true

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val file = imageFile(uri)
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns).apply {
            addRow(columns.map { column ->
                when (column) {
                    OpenableColumns.DISPLAY_NAME -> "剪贴板图片.png"
                    OpenableColumns.SIZE -> file.length()
                    else -> null
                }
            })
        }
    }

    override fun getType(uri: Uri): String? =
        if (uri.pathSegments.singleOrNull()?.matches(filenamePattern) == true) "image/png" else null

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException()
        return ParcelFileDescriptor.open(imageFile(uri), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?): Int =
        throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?): Int =
        throw UnsupportedOperationException()

    private fun imageFile(uri: Uri): File {
        val context = context ?: throw FileNotFoundException()
        val filename = uri.pathSegments.singleOrNull()?.takeIf(filenamePattern::matches)
            ?: throw FileNotFoundException()
        return File(directory(context), filename).takeIf {
            it.isFile && System.currentTimeMillis() - it.lastModified() in 0..lifetimeMs
        } ?: throw FileNotFoundException()
    }

    companion object {
        private const val lifetimeMs = 3_600_000L
        private val filenamePattern = Regex("[A-Za-z0-9_-]{22}\\.png")
        private fun directory(context: Context) = File(context.cacheDir, "clipboard-images")

        internal fun cleanup(context: Context) {
            directory(context).listFiles()?.forEach { file ->
                if (System.currentTimeMillis() - file.lastModified() !in 0..lifetimeMs) file.delete()
            }
        }

        internal fun markCurrent(context: Context, file: File) {
            directory(context).listFiles()?.forEach { if (it != file) it.delete() }
            Handler(Looper.getMainLooper()).postDelayed({ file.delete() }, lifetimeMs)
        }

        internal fun stage(context: Context, png: ByteArray): File {
            check(png.size in 1..clipboardImageMaxBytes)
            val dir = directory(context)
            check(dir.isDirectory || dir.mkdirs())
            val file = File(dir, randomId(16) + ".png")
            check(file.createNewFile())
            return try {
                file.writeBytes(png)
                file
            } catch (error: Exception) {
                file.delete()
                throw error
            }
        }

        internal fun clip(context: Context, file: File): ClipData {
            val uri = Uri.Builder().scheme("content").authority(context.packageName + ".clipboard-images")
                .appendPath(file.name).build()
            return ClipData.newUri(context.contentResolver, "剪贴板图片", uri).apply {
                if (Build.VERSION.SDK_INT >= 33) description.extras = PersistableBundle().apply {
                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                }
            }
        }
    }
}
