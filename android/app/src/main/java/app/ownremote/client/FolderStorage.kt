package app.ownremote.client

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.webkit.MimeTypeMap
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale

internal data class FolderSource(val offer: FolderOffer, val children: Map<Int, Uri>)

internal fun copyDocumentBytes(input: InputStream, output: OutputStream, active: () -> Boolean) {
    val bytes = ByteArray(64 * 1024)
    while (true) {
        check(active())
        val count = input.read(bytes)
        check(active())
        if (count == -1) return
        output.write(bytes, 0, count)
    }
}

internal class FolderStorage(private val resolver: ContentResolver) {
    private data class Item(val id: String, val name: String, val directory: Boolean)

    fun scan(
        tree: Uri,
        id: String,
        active: () -> Boolean,
        digest: (Uri, Long) -> Pair<String, Long>,
    ): FolderSource {
        val root = rootDocument(tree)
        val rootItem = item(root)
        check(rootItem.directory && validFolderComponent(rootItem.name))
        val seenIds = hashSetOf(rootItem.id)
        val seenPaths = HashSet<String>()
        val entries = ArrayList<FolderEntry>()
        val files = HashMap<Int, Uri>()
        var remaining = folderMaxBytes
        fun scanChildren(parent: Uri, parts: List<String>) {
            visitChildren(parent, active) { child ->
                val path = parts + child.name
                val relative = path.joinToString("/")
                check(entries.size < folderMaxEntries && path.size <= folderMaxDepth &&
                    rootItem.name.length + 1 + relative.length <= folderMaxPath && validFolderComponent(child.name) &&
                    seenIds.add(child.id) && seenPaths.add(folderPathKey(relative)))
                val uri = DocumentsContract.buildDocumentUriUsingTree(tree, child.id)
                if (child.directory) {
                    entries += FolderEntry(path)
                    scanChildren(uri, path)
                } else {
                    val (hash, bytes) = digest(uri, minOf(remaining, folderMaxFileBytes))
                    check(active() && bytes in 0..remaining)
                    remaining -= bytes
                    files[entries.size] = uri
                    entries += FolderEntry(path, bytes, hash)
                }
            }
        }
        scanChildren(root, emptyList())
        val offer = FolderOffer(id, rootItem.name, entries)
        check(active() && offer.json().toString().toByteArray(Charsets.UTF_8).size <= folderManifestBytes)
        return FolderSource(offer, files)
    }

    fun prepareDestination(tree: Uri, offer: FolderOffer, active: () -> Boolean, allowExisting: Boolean = false): Map<List<String>, Uri> {
        val parent = rootDocument(tree)
        check(item(parent).directory)
        val root = createOrReuseDirectory(parent, offer.name, active, allowExisting)
        val directories = mutableMapOf(emptyList<String>() to root)
        for (entry in offer.entries) {
            if (entry.size != null) continue
            val prefix = directories.getValue(entry.parts.dropLast(1))
            directories[entry.parts] = createOrReuseDirectory(prefix, entry.parts.last(), active, allowExisting)
        }
        check(active())
        return directories
    }

    fun verifiedFolderPrefix(
        offer: FolderOffer,
        directories: Map<List<String>, Uri>,
        active: () -> Boolean,
        digest: (Uri, Long) -> Pair<String, Long>,
    ): Int {
        var completed = 0
        for (index in offer.fileIndices) {
            check(active())
            val entry = offer.entries[index]
            val parent = directories.getValue(entry.parts.dropLast(1))
            val name = entry.parts.last()
            val expectedSize = checkNotNull(entry.size)
            val expectedHash = checkNotNull(entry.sha256)
            val key = folderPathKey(name)
            var found: Item? = null
            visitChildren(parent, active) { child ->
                if (folderPathKey(child.name) == key) {
                    check(found == null)
                    found = child
                }
            }
            val existing = found ?: break
            check(!existing.directory && existing.name == name)
            val uri = DocumentsContract.buildDocumentUriUsingTree(parent, existing.id)
            val (actualHash, actualSize) = digest(uri, expectedSize)
            check(active() && actualSize == expectedSize && actualHash == expectedHash)
            completed++
        }
        return completed
    }

    private fun createOrReuseDirectory(parent: Uri, name: String, active: () -> Boolean, allowExisting: Boolean): Uri {
        check(validFolderComponent(name) && active())
        if (allowExisting) {
            val key = folderPathKey(name)
            var existing: Item? = null
            visitChildren(parent, active) { child ->
                if (folderPathKey(child.name) == key) {
                    check(existing == null)
                    existing = child
                }
            }
            existing?.let { match ->
                check(match.directory && match.name == name)
                return DocumentsContract.buildDocumentUriUsingTree(parent, match.id)
            }
        }
        return create(parent, name, Document.MIME_TYPE_DIR, active)
    }

    fun save(parent: Uri, name: String, part: File, active: () -> Boolean) {
        // Ask for the type matching the name so providers such as ExternalStorageProvider keep its suffix.
        val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
        val target = create(parent, name, mime, active)
        try {
            check(active())
            (resolver.openOutputStream(target, "wt") ?: error("destination unavailable")).use { output ->
                part.inputStream().use { input -> copyDocumentBytes(input, output, active) }
            }
            check(active())
        } catch (error: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, target) }
            throw error
        }
    }

    private fun rootDocument(tree: Uri): Uri {
        require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree))
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    }

    private fun create(parent: Uri, name: String, mime: String, active: () -> Boolean): Uri {
        check(validFolderComponent(name) && active())
        val existing = HashSet<String>()
        val key = folderPathKey(name)
        visitChildren(parent, active) { child ->
            check(folderPathKey(child.name) != key)
            existing.add(child.id)
        }
        check(active())
        val returned = DocumentsContract.createDocument(resolver, parent, mime, name) ?: error("cannot create document")
        val id = DocumentsContract.getDocumentId(returned)
        check(returned.authority == parent.authority && id !in existing && id != DocumentsContract.getDocumentId(parent))
        val document = DocumentsContract.buildDocumentUriUsingTree(parent, id)
        val actual = item(document)
        // Verify this is a newly created child, so accidental duplicate-name/provider substitutions cannot be opened.
        var exists = false
        visitChildren(parent, { true }) { child ->
            if (child.id == id) exists = true
        }
        check(exists && actual.id == id)
        if (actual.name != name || actual.directory != (mime == Document.MIME_TYPE_DIR) || !active()) {
            if (!actual.directory) runCatching { DocumentsContract.deleteDocument(resolver, document) }
            error("provider changed the requested destination")
        }
        return document
    }

    private fun item(uri: Uri): Item = resolver.query(uri, columns, null, null, null)?.use { cursor ->
        check(cursor.moveToFirst())
        Item(cursor.getString(0), cursor.getString(1), cursor.getString(2) == Document.MIME_TYPE_DIR)
    } ?: error("cannot read the selected document")

    private fun visitChildren(parent: Uri, active: () -> Boolean, visit: (Item) -> Unit) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(parent, DocumentsContract.getDocumentId(parent))
        val cursor = resolver.query(children, columns, null, null, null) ?: error("cannot enumerate folder")
        cursor.use {
            while (it.moveToNext()) {
                check(active())
                visit(Item(it.getString(0), it.getString(1), it.getString(2) == Document.MIME_TYPE_DIR))
            }
        }
    }

    companion object {
        private val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE)
    }
}
