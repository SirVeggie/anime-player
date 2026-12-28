package dev.anime.player

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.system.Os
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException

/** A folder the user picked. Every operation stays below its document tree. */
internal class Tree(private val context: Context, val uri: Uri) {
    class Doc(val id: String, val name: String, val dir: Boolean, val size: Long)
    class Space(val free: Long, val total: Long)
    enum class Status { READY, READONLY, NO_ACCESS, DISCONNECTED }

    private val resolver = context.contentResolver
    val root: String = DocumentsContract.getTreeDocumentId(uri)
    /** "primary" or a removable volume's UUID. A drive's label is never an identity. */
    val volume: String = root.substringBefore(':')

    fun document(id: String): Uri = DocumentsContract.buildDocumentUriUsingTree(uri, id)

    private fun list(target: Uri): List<Doc>? = resolver.query(target, columns, null, null, null)?.use {
        buildList {
            while (it.moveToNext()) add(Doc(it.getString(0), it.getString(1) ?: continue,
                it.getString(2) == Document.MIME_TYPE_DIR, if (it.isNull(3)) 0 else it.getLong(3)))
        }
    }

    fun children(id: String): List<Doc> = list(DocumentsContract.buildChildDocumentsUriUsingTree(uri, id))
        ?: throw IOException("Cannot list folder")

    fun find(id: String): Doc? = list(document(id))?.firstOrNull()

    val removable get() = DriveFile.removable(document(root))

    fun status(): Status = try {
        when {
            find(root) == null -> Status.DISCONNECTED
            resolver.persistedUriPermissions.any { it.uri == uri && it.isWritePermission } -> Status.READY
            else -> Status.READONLY
        }
    } catch (_: SecurityException) { Status.NO_ACCESS } catch (_: Exception) { Status.DISCONNECTED }

    /** The provider may alter a name to avoid a clash, so callers use the returned document. */
    fun create(parent: String, name: String, dir: Boolean = false): Doc = resolved(DocumentsContract.createDocument(
        resolver, document(parent), if (dir) Document.MIME_TYPE_DIR else "application/octet-stream", name))

    fun rename(id: String, name: String): Doc = resolved(DocumentsContract.renameDocument(resolver, document(id), name))

    private fun resolved(result: Uri?): Doc =
        find(DocumentsContract.getDocumentId(result ?: throw IOException("Storage refused the file")))
            ?: throw FileNotFoundException()

    fun delete(id: String) {
        require(id != root)
        if (!DocumentsContract.deleteDocument(resolver, document(id))) throw IOException("Storage refused deletion")
    }

    fun open(id: String, mode: String): ParcelFileDescriptor =
        resolver.openFileDescriptor(document(id), mode) ?: throw FileNotFoundException()

    /** For files that stay open, so unplugging the drive doesn't take the app down. */
    fun hold(id: String, mode: String): DriveFile = DriveFile.open(context, document(id), mode)

    /** Null when larger than [limit]. */
    fun read(doc: Doc, limit: Int): ByteArray? {
        if (doc.size > limit) return null
        val out = java.io.ByteArrayOutputStream()
        ParcelFileDescriptor.AutoCloseInputStream(open(doc.id, "r")).use { input ->
            val buffer = ByteArray(65536)
            while (out.size() <= limit) {
                val n = input.read(buffer)
                if (n < 0) break
                out.write(buffer, 0, n)
            }
        }
        return out.toByteArray().takeIf { it.size <= limit }
    }

    fun write(id: String, bytes: ByteArray) = open(id, "rw").use { file ->
        FileOutputStream(file.fileDescriptor).use {
            it.channel.truncate(0)
            it.write(bytes)
            it.fd.sync()
        }
    }

    /** The series folder's manifest text. Empty when it exists but can't be used. */
    fun manifestText(kids: List<Doc>): String? {
        for (name in listOf(Portable.MANIFEST, Portable.STAGED)) {
            val doc = kids.find { !it.dir && it.name == name } ?: continue
            return read(doc, Portable.MAX_MANIFEST)?.toString(Charsets.UTF_8) ?: ""
        }
        return null
    }

    /** A crash at any point leaves either file readable. */
    fun replace(parent: String, name: String, staged: String, bytes: ByteArray) {
        val kids = children(parent)
        val old = kids.find { it.name == name }
        // Without a finished file, a staged one may be the only copy. Finish it first.
        var current = old
        kids.find { it.name == staged }?.let {
            if (old == null) current = rename(it.id, name) else delete(it.id)
        }
        val doc = create(parent, staged)
        write(doc.id, bytes)
        current?.let { delete(it.id) }
        rename(doc.id, name)
    }

    fun space(): Space? {
        runCatching {
            open(root, "r").use { Os.fstatvfs(it.fileDescriptor) }.let {
                if (it.f_blocks > 0) return Space(it.f_bavail * it.f_frsize, it.f_blocks * it.f_frsize)
            }
        }
        if (android.os.Build.VERSION.SDK_INT >= 30) runCatching {
            android.os.StatFs(description()!!.directory!!.path).let { return Space(it.availableBytes, it.totalBytes) }
        }
        return null
    }

    private fun description() = context.getSystemService(StorageManager::class.java).storageVolumes
        .find { if (volume == "primary") it.isPrimary else it.uuid.equals(volume, true) }

    /** Null while unplugged. */
    fun volumeName(): String? = runCatching { description()?.getDescription(context) }.getOrNull()

    private companion object {
        val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE)
    }
}
