package dev.anime.player

import android.content.Context
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

internal const val GIB = 1L shl 30
internal const val SEGMENT_SECONDS = 8

internal data class Piece(val id: String, val quality: Int, val index: Long) {
    init { require(pcId.matches(id) && quality in listOf(0,480,720) && index >= -2) }
    val prefix get() = "$id.$quality.$index"
}

/** Private persistent storage. File modification time is insertion time, never access time.
 * Each file carries its checksum in its name. Unfinished writes never enter the index. */
internal class StreamCache(private val dir: File, limit: Long, private val reserve: () -> Long = { 0 }) {
    private val entries = linkedMapOf<Piece, File>()
    private val inflight = ConcurrentHashMap<Piece, FutureTask<ByteArray>>()
    private var used = 0L
    @Volatile var limit = limit
        private set

    init {
        dir.mkdirs()
        for (f in dir.listFiles().orEmpty().sortedBy { it.lastModified() }) {
            if (f.extension == "tmp") { f.delete(); continue }
            val parts = f.name.split('.')
            if (parts.size != 4 || parts.last().length != 64) continue
            val key = runCatching { Piece(parts[0],parts[1].toInt(),parts[2].toLong()) }.getOrNull() ?: continue
            if (f.length() !in 1..CHUNK.toLong()) { f.delete(); continue }
            remove(key)
            entries[key] = f
            used += f.length()
        }
        trim()
    }

    private fun remove(key: Piece) {
        val file = entries[key] ?: return
        val length = file.length()
        if (!file.exists() || file.delete()) {
            entries.remove(key)
            used -= length
        }
    }

    @Synchronized fun resize(bytes: Long) {
        require(bytes >= 0)
        limit = bytes
        trim()
    }

    @Synchronized fun trim(quality: Int? = null) {
        val cutoff = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1)
        for ((key,f) in entries.toMap()) if (key.quality != 0 &&
            (f.lastModified() < cutoff || quality != null && quality != key.quality)) remove(key)
        makeRoom(0)
    }

    private fun makeRoom(bytes: Long) {
        if (used + bytes <= limit) return
        // Discard temporary encodes before dipping into originals.
        for (key in entries.keys.sortedBy { it.quality == 0 }) {
            if (used + bytes <= limit) break
            remove(key)
        }
    }

    @Synchronized fun promoted(id: String) {
        entries.keys.filter { it.id == id && it.quality == 0 }.forEach(::remove)
    }

    @Synchronized fun length(key: Piece) = entries[key]?.length()
    @Synchronized fun has(key: Piece) = entries.containsKey(key)
    @Synchronized fun bytes() = used
    @Synchronized fun indexes(id: String, quality: Int) =
        entries.keys.filter { it.index >= 0 && it.quality == quality && it.id == id }.map { it.index }.sorted()
    @Synchronized fun complete(): List<String> = entries.keys.filter { it.index == -1L }.mapNotNull { key ->
        val seconds = runCatching { JSONObject(entries.getValue(key).readText()).getDouble("seconds") }.getOrNull()
            ?: return@mapNotNull null
        if (seconds <= 0 || seconds > 86400) return@mapNotNull null
        val count = kotlin.math.ceil(seconds / SEGMENT_SECONDS).toLong()
        if ((0L until count).all { key.copy(index = it) in entries }) "${key.id}.${key.quality}" else null
    }

    @Synchronized fun totals(): Map<Pair<String,Int>,Long> {
        val totals = mutableMapOf<Pair<String,Int>,Long>()
        for ((k,f) in entries) if (k.index >= 0) {
            val group = k.id to k.quality
            totals[group] = (totals[group] ?: 0L) + f.length()
        }
        return totals
    }

    private fun cached(key: Piece): ByteArray? {
        val file = synchronized(this) { entries[key] } ?: return null
        return try {
            file.readBytes().also { verifyChunk(it, file.extension) }
        } catch (_: Exception) {
            synchronized(this) { if (entries[key] == file) remove(key) }
            null
        }
    }

    @Synchronized private fun put(key: Piece, data: ByteArray) {
        if (key in entries || data.size !in 1..CHUNK || data.size > limit) return
        val length = data.size.toLong()
        if (dir.usableSpace < reserve() + length && used + length <= limit) return
        makeRoom(length)
        if (used + length > limit || dir.usableSpace < reserve() + length) return
        val hash = Portable.hex(MessageDigest.getInstance("SHA-256").digest(data))
        val target = File(dir, "${key.prefix}.$hash")
        val temp = File(dir, "${key.prefix}.tmp")
        try {
            temp.writeBytes(data)
            if (temp.renameTo(target)) {
                entries[key] = target
                used += length
            }
        } finally { temp.delete() }
    }

    /** Share an in-flight read even when the caller is promoting a stream to a download.
     * Independent waiters can cancel without closing another consumer's socket. */
    fun get(key: Piece, cancel: Cancel, retain: Boolean = true, load: () -> ByteArray): ByteArray {
        cancel.check()
        val task = FutureTask {
            cached(key) ?: load().also { bytes ->
                if (retain) try { put(key, bytes) } catch (_: IOException) { /* allow uncached playback */ }
            }
        }
        val existing = inflight.putIfAbsent(key,task)
        val active = existing ?: task
        try {
            if (existing == null) task.run()
            while (true) {
                cancel.check()
                try { return active.get(150,TimeUnit.MILLISECONDS) }
                catch (_: TimeoutException) { continue }
                catch (e: java.util.concurrent.ExecutionException) {
                    if (existing != null && e.cause is IOException) {
                        inflight.remove(key,existing)
                        return get(key,cancel,retain,load)
                    }
                    throw e.cause as? Exception ?: e
                }
            }
        } finally { if (existing == null) inflight.remove(key,task) }
    }
}

/** Shared by playback and the download queue, including removable destinations. */
internal class Streaming(context: Context) {
    private val root = context.noBackupFilesDir
    private val prefs = context.getSharedPreferences("download-limits",Context.MODE_PRIVATE)
    val cache = StreamCache(File(context.noBackupFilesDir,"streams-v1"),prefs.getLong("cache",8*GIB)) {
        prefs.getLong("reserve",GIB)
    }
    val quality get() = prefs.getInt("quality",0)
    val preload get() = prefs.getBoolean("preload",false)
    private val readers = mutableSetOf<String>()
    val completed = ConcurrentHashMap<String, (Long,Int) -> ByteArray?>()
    val writing = ConcurrentHashMap.newKeySet<String>()
    /** Downloaded in full since the app started. */
    val saved = ConcurrentHashMap.newKeySet<String>()
    /** Bytes a running download has from the start of the file. */
    val written = ConcurrentHashMap<String, Long>()
    val partial = ConcurrentHashMap<String, (Long,Int) -> ByteArray?>()

    @Synchronized fun open(id: String) { readers.add(id) }
    @Synchronized fun close(id: String) {
        readers.remove(id)
        completed.remove(id)
    }
    @Synchronized fun downloaded(id: String, read: (Long,Int) -> ByteArray?) {
        // A running player can now read the destination even if its cache is smaller than the video.
        if (id in readers) completed[id] = read
        saved.add(id)
        cache.promoted(id)
    }
    fun download(id: String, offset: Long, count: Int, fetch: () -> ByteArray): ByteArray {
        val data = cache.get(Piece(id,0,offset / CHUNK), Cancel(),false,fetch)
        check(data.size == count)
        return data
    }

    fun configure(m: JSONObject) {
        val q = m.getInt("quality")
        val limit = m.getLong("limit")
        require(q in listOf(0,480,720) && limit in 1..512)
        prefs.edit().putInt("quality",q).putBoolean("preload",m.getBoolean("preload")).putLong("cache",limit*GIB).apply()
        cache.resize(limit*GIB)
        cache.trim(q)
    }

    fun state(): JSONObject {
        cache.trim()
        val totals = JSONObject()
        for ((key,n) in cache.totals()) totals.put("${key.first}.${key.second}",n)
        return JSONObject().put("type","streaming").put("quality",quality).put("preload",preload)
            .put("complete", JSONArray(cache.complete())).put("limit",cache.limit/GIB).put("used",cache.bytes()).put("cached",totals)
    }

    companion object {
        private var instance: Streaming? = null
        @Synchronized fun get(context: Context): Streaming =
            instance?.takeIf { it.root == context.noBackupFilesDir } ?: Streaming(context.applicationContext).also { instance = it }
    }
}
