package app.ownremote.client

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

class UpdateApkProvider : ContentProvider() {
    override fun onCreate() = true

    override fun getType(uri: Uri): String = mimeType

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException()
        return ParcelFileDescriptor.open(apk(uri), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): MatrixCursor {
        val file = apk(uri)
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns).apply {
            addRow(columns.map {
                when (it) {
                    OpenableColumns.DISPLAY_NAME -> "Own Remote.apk"
                    OpenableColumns.SIZE -> file.length()
                    else -> null
                }
            })
        }
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?,
                        selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()

    private fun apk(uri: Uri): File {
        val app = context ?: throw FileNotFoundException()
        val filename = uri.pathSegments.singleOrNull()?.takeIf(apkName::matches) ?: throw FileNotFoundException()
        return File(directory(app), filename).takeIf { it.isFile } ?: throw FileNotFoundException()
    }

    companion object {
        internal const val mimeType = "application/vnd.android.package-archive"
        private val apkName = Regex("[A-Za-z0-9_-]{22}\\.apk")
        internal fun directory(context: Context): File = File(context.cacheDir, "verified-updates")
        internal fun uri(context: Context, file: File): Uri = Uri.Builder().scheme("content")
            .authority(context.packageName + ".updates").appendPath(file.name).build()
    }
}
