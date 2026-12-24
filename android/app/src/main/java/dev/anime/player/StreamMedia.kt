package dev.anime.player

import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors
import kotlin.math.ceil

/** Original pieces are byte ranges. Lower qualities use independently encoded time ranges. */
internal class StreamMedia(private val store: Streaming, private val link: PcLink, item: JSONObject, val quality: Int) {
    val id = item.getString("id")
    val size = item.getLong("size")
    init { require(pcId.matches(id) && size > 0) }

    fun duration(cancel: Cancel): Double {
        val raw = store.cache.get(Piece(id,quality,-1),cancel) {
            val reply = link.request(Request("/pc/stream/$id/duration",1024),cancel)
            check(reply.code == 200) { "Update the desktop app for reduced quality." }
            reply.body
        }
        return JSONObject(raw.decodeToString()).getDouble("seconds").also { require(it > 0 && it <= 86400) }
    }

    private fun fetch(path: String, limit: Int, cancel: Cancel): ByteArray {
        val reply = link.request(Request(path,limit),cancel)
        if (reply.code != 200) throw IOException("PC returned ${reply.code}")
        verifyChunk(reply.body,reply["x-chunk-sha256"] ?: "")
        return reply.body
    }

    fun read(index: Long, cancel: Cancel): ByteArray {
        val key = Piece(id,quality,index)
        if (quality != 0) return store.cache.get(key,cancel) {
            fetch("/pc/stream/$id/$quality/$index",CHUNK,cancel)
        }
        val offset = index * CHUNK
        val count = minOf(CHUNK.toLong(),size-offset).toInt()
        require(count > 0)
        store.completed[id]?.invoke(offset,count)?.let { return it }
        store.partial[id]?.invoke(offset,count)?.let { return it }
        return store.cache.get(key,cancel) {
            fetch("/pc/episode/$id/$offset",count,cancel).also { check(it.size == count) }
        }.also { check(it.size == count) }
    }

    fun subtitles(cancel: Cancel) = store.cache.get(Piece(id,quality,-2),cancel) {
        fetch("/pc/stream/$id/subtitles",CHUNK,cancel)
    }

    /**
     * What is on this device, as parts of the whole from 0 to 1. For the original that goes by bytes,
     * so it can be a little off from the time.
     */
    fun loaded(seconds: Double): List<Pair<Double, Double>> {
        val whole = if (quality == 0) size.toDouble() else seconds
        val piece = if (quality == 0) CHUNK.toDouble() else SEGMENT_SECONDS.toDouble()
        if (whole <= 0) return emptyList()
        if (quality == 0 && (store.completed.containsKey(id) || id in store.saved)) return listOf(0.0 to 1.0)
        val parts = store.cache.indexes(id, quality).map { it * piece / whole to minOf(1.0, (it + 1) * piece / whole) }
        val start = if (quality == 0) (store.written[id] ?: 0) / whole else 0.0
        val out = mutableListOf<Pair<Double, Double>>()
        for (p in (if (start > 0) listOf(0.0 to minOf(1.0, start)) else emptyList()) + parts) {
            val last = out.lastOrNull()
            if (last != null && p.first <= last.second + 1e-9) out[out.size - 1] = last.first to maxOf(last.second, p.second)
            else if (p.first < 1) out += p
        }
        return out
    }

    /** One forward pass, independent of pause. Stop before cycling through our own buffer. */
    fun fill(cancel: Cancel, available: Long, resumeSeconds: Double = 0.0): Long {
        val count = if (quality == 0) (size-1)/CHUNK+1 else ceil(duration(cancel)/SEGMENT_SECONDS).toLong()
        var left = available
        // Fill from the resume point first, then backfill earlier segments.
        val first = if (quality == 0) 0L else (resumeSeconds / SEGMENT_SECONDS).toLong().coerceIn(0L,count-1)
        for (step in 0L until count) {
            val i = (first + step) % count
            cancel.check()
            if (quality == 0) {
                // The download brings it in. Wait, so what comes next doesn't compete with it.
                while (id in store.writing) { cancel.check(); Thread.sleep(200) }
                // It is out of the cache then, and leaves all the room to the next one.
                if (id in store.saved || store.completed.containsKey(id)) return available
            }
            val key = Piece(id,quality,i)
            if (left <= 0 || (quality == 0 && left < minOf(CHUNK.toLong(),size-i*CHUNK))) return 0
            val bytes = store.cache.length(key) ?: read(i,cancel).size.toLong()
            if (!store.cache.has(key)) return 0
            left -= bytes
        }
        return left
    }
}

internal class ReadAhead(private val store: Streaming) : AutoCloseable {
    private val cancel = Cancel()
    private val worker = Executors.newSingleThreadExecutor()
    fun begin(current: StreamMedia?, next: StreamMedia?, resume: Double = 0.0, complete: () -> Unit = {}) {
        worker.execute {
            // Foreground reads always retry independently if speculative work stopped.
            runCatching {
                val left = current?.fill(cancel,store.cache.limit,resume) ?: store.cache.limit
                if (left > 0 && next != null && store.preload) {
                    if (next.quality != 0) runCatching { next.subtitles(cancel) }
                    next.fill(cancel,left)
                }
            }
            if (!cancel.cancelled) complete()
        }
    }
    override fun close() { cancel.cancel(); worker.shutdownNow() }
}
