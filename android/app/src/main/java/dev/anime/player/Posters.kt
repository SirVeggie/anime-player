package dev.anime.player

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import org.json.JSONArray
import java.io.File
import java.io.InputStream
import java.util.concurrent.Executors

/** The local library reads disk only. PC browsing and downloads populate this cache. */
internal class Posters(context: Context, private val link: PcLink) {
    private val dir = File(context.filesDir, "posters").apply { mkdirs() }
    private val key = Regex("[0-9a-f]{64}")
    private val locks = Array(4) { Any() }
    private companion object {
        val background = Executors.newSingleThreadExecutor()
    }

    fun prefetch(episodes: JSONArray) {
        val ids = (0 until episodes.length()).map { episodes.getJSONObject(it).optString("poster") }
            .filter { key.matches(it) }.distinct()
        background.execute {
            for (id in ids) open(id, true)?.close()
        }
    }

    fun open(id: String, online: Boolean): InputStream? {
        if (!key.matches(id)) return null
        val file = File(dir, id)
        return runCatching {
            if (!file.exists() && online) synchronized(locks[id.hashCode() and 3]) {
                if (!file.exists()) fetch(file)
            }
            if (file.isFile) file.inputStream() else null
        }.getOrNull()
    }

    /** Keeps a drive's cover for when the drive is unplugged. */
    fun has(id: String) = key.matches(id) && File(dir, id).isFile
    fun add(id: String, bytes: ByteArray) {
        if (!key.matches(id)) return
        // Never waits for a download of the same cover. The library, and with it playback, runs on this thread.
        if (!has(id)) runCatching { store(File(dir, id), bytes) }
    }

    private fun fetch(file: File) {
        val reply = link.request(Request("/pc/poster/" + file.name, 4 * 1024 * 1024, timeout = 12_000), eager = false)
        require(reply.code == 200 && reply.body.isNotEmpty())
        store(file, reply.body)
    }

    private fun store(file: File, bytes: ByteArray) {
        val tmp = File.createTempFile("cover", ".tmp", dir)
        try {
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            require(opts.outWidth in 1..8192 && opts.outHeight in 1..8192)
            while (maxOf(opts.outWidth, opts.outHeight) / opts.inSampleSize.coerceAtLeast(1) > 960)
                opts.inSampleSize = opts.inSampleSize.coerceAtLeast(1) * 2
            opts.inJustDecodeBounds = false
            val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return
            try {
                tmp.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, 89, it)) }
                check(tmp.renameTo(file))
            } finally { bitmap.recycle() }
        } finally { tmp.delete() }
    }
}
