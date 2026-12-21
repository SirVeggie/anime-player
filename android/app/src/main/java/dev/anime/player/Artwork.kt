package dev.anime.player

import android.content.ContentResolver
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.util.LruCache
import java.io.ByteArrayOutputStream
import java.io.InputStream

/** Only a series' first episode can provide artwork. Decode on WebView's
 * request threads, one at a time, and keep a bounded in-memory cache. */
class Artwork(private val resolver: ContentResolver) {
    @Volatile var sources: Map<String, Uri> = emptyMap()
    @Volatile var suspended = false
    private val cache = object : LruCache<Uri, ByteArray>(8 * 1024 * 1024) {
        override fun sizeOf(key: Uri, value: ByteArray) = value.size
    }

    @Synchronized fun open(id: String): InputStream? {
        val uri = sources[id] ?: return null
        cache.get(uri)?.let { return it.inputStream() }
        if (suspended || Build.VERSION.SDK_INT < 27) return null
        val reader = MediaMetadataRetriever()
        try {
            resolver.openFileDescriptor(uri, "r")?.use { file ->
                reader.setDataSource(file.fileDescriptor)
                val duration = reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                    ?.toLongOrNull() ?: return null
                val frame = reader.getScaledFrameAtTime(
                    minOf(duration * 150, 180_000_000L),
                    MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 768, 480
                ) ?: return null
                val output = ByteArrayOutputStream()
                try {
                    if (!frame.compress(Bitmap.CompressFormat.JPEG, 85, output)) return null
                } finally {
                    frame.recycle()
                }
                val bytes = output.toByteArray()
                cache.put(uri, bytes)
                return bytes.inputStream()
            }
        } catch (_: Exception) {
            // Unsupported codecs or inaccessible documents use the initials fallback.
        } finally {
            reader.release()
        }
        return null
    }
}
