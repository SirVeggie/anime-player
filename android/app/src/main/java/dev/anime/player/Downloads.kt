package dev.anime.player

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.security.MessageDigest
import java.util.concurrent.Executors

internal const val CHUNK = 8 * 1024 * 1024
internal val pcId = Regex("[1-9][0-9]{0,14}-[a-f0-9]{64}")

internal fun verifyChunk(bytes: ByteArray, sha: String) {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    require(digest.joinToString("") { "%02x".format(it) } == sha) { "Invalid chunk" }
}

// Only complete, verified chunks are durable resume points.
internal fun downloadFile(file: File, size: Long, fetch: (Long, Int) -> ByteArray) {
    RandomAccessFile(file, "rw").use { downloadTo(it.channel, it.channel, size, null, {}, fetch) }
}

/** [digest] covers the whole file, so a resumed copy first reads back what it already has. */
/** Cuts a partial file back to whole chunks and returns its length. */
internal fun trim(out: FileChannel, size: Long): Long {
    var offset = out.size()
    if (offset > size) offset = 0
    if (offset != size) offset -= offset % CHUNK
    if (offset != out.size()) out.truncate(offset)
    return offset
}

internal fun downloadTo(input: FileChannel, out: FileChannel, size: Long, digest: MessageDigest?,
                        check: () -> Unit, fetch: (Long, Int) -> ByteArray) {
    require(size > 0)
    var offset = trim(out, size)
    if (digest != null) {
        val buffer = ByteBuffer.allocate(1024 * 1024)
        var at = 0L
        while (at < offset) {
            check()
            buffer.clear()
            val n = input.read(buffer, at)
            if (n <= 0) throw IOException("Cannot read back the partial file")
            buffer.flip()
            digest.update(buffer)
            at += n
        }
    }
    while (offset < size) {
        val count = minOf(CHUNK.toLong(), size - offset).toInt()
        val data = fetch(offset, count)
        require(data.size == count)
        val buffer = ByteBuffer.wrap(data)
        var at = offset
        while (buffer.hasRemaining()) at += out.write(buffer, at)
        out.force(false)
        digest?.update(data)
        offset += count
    }
}

internal fun available(free: Long, reserve: Long, used: Long, budget: Long): Long =
    maxOf(0, minOf(free - reserve, if (budget == 0L) Long.MAX_VALUE else budget - used))

/** The episode in the player: its PC series, and the PC file if known. */
internal data class Watching(val series: String, val id: String?)

/** A download gave way to a more urgent one. Its finished chunks stay. */
internal class Switched : IOException("Switched")

internal class DownloadQueue {
    private val pending = linkedSetOf<String>()
    private var done = 0
    /** When each series last had an episode finished. */
    private val turns = mutableMapOf<String, Int>()

    @Synchronized fun add(ids: List<String>) {
        if (pending.isEmpty()) { done = 0; turns.clear() }
        pending.addAll(ids)
    }
    @Synchronized fun clear() { pending.clear() }
    @Synchronized fun finish(id: String, series: String? = null) {
        if (!pending.remove(id)) return
        done++
        if (series != null) turns[series] = done
    }
    /** What waits, in the order it was queued. */
    @Synchronized fun snapshot() = done to pending.toList()

    /**
     * The order to download in. What is being watched always goes first, from that episode on.
     * With [smart] the other series take turns, those without a turn yet by [recent], the last watched first.
     */
    @Synchronized fun plan(catalog: Map<String, JSONObject>, smart: Boolean, recent: List<String>, watching: Watching?): List<String> {
        fun series(id: String) = catalog[id]?.optString("series") ?: id
        fun number(id: String?) = catalog[id]?.optDouble("number")?.takeIf { it.isFinite() }
        val (first, rest) = pending.partition { watching != null && series(it) == watching.series }
        val current = number(watching?.id)
        val urgent = first.sortedBy {
            val n = number(it)
            if (it == watching?.id) 0 else if (current == null || n == null || n > current) 1 else 2
        }
        if (!smart) return urgent + rest
        val rank = recent.withIndex().associate { it.value to it.index }
        val groups = rest.groupBy(::series).entries
            .sortedWith(compareBy({ turns[it.key] ?: 0 }, { rank[it.key] ?: Int.MAX_VALUE })).map { it.value }
        val rounds = groups.maxOfOrNull { it.size } ?: 0
        return urgent + (0 until rounds).flatMap { round -> groups.mapNotNull { it.getOrNull(round) } }
    }
}

internal fun <T> retryTransfer(
    cancelled: () -> Boolean,
    wait: (Long) -> Unit = { Thread.sleep(it) },
    notify: (Int) -> Unit,
    fetch: () -> T
): T {
    var attempts = 0
    while (true) {
        if (cancelled()) throw IOException("Paused")
        try { return fetch() }
        catch (e: IOException) {
            if (attempts == 3 || cancelled()) throw e
            notify(++attempts)
            wait(500L shl (attempts - 1))
        }
    }
}

internal fun checkSpace(free: Long, used: Long, remaining: Long, budget: Long, reserve: Long) {
    check(budget == 0L || remaining <= budget - used) { "Download budget reached. Adjust the limits in Data & Storage." }
    check(remaining <= free - reserve) { "Not enough free space. Remove downloads or adjust your reserve." }
}

internal class Downloads(
    context: Context,
    private val link: PcLink,
    private val emit: (JSONObject) -> Unit,
    private val onBrowse: (JSONObject) -> Unit,
    private val restoreIndex: (List<Pair<JSONObject, File>>) -> Unit,
    private val index: (JSONObject, File?) -> Unit,
    private val library: () -> Library,
    private val poster: (id: String, online: Boolean) -> ByteArray?,
    private val indexSeries: (folder: String, docId: String, name: String) -> Unit,
    private val source: ((path: String, size: Int?) -> ByteArray)? = null,
) {
    private val streams by lazy { Streaming.get(context) }
    private val limits = context.getSharedPreferences("download-limits", Context.MODE_PRIVATE)
    // App storage keeps the original keys. Free space is a floor per physical volume, a budget is per folder.
    private fun budget(location: String) = limits.getLong(if (location == APP) "budget" else "budget:$location", 0L)
    private fun reserve(volume: String) = limits.getLong(if (volume == "primary") "reserve" else "reserve:$volume", 1L shl 30)
    private val targets = java.util.concurrent.ConcurrentHashMap<String, String>()
    private val seriesInfo = mutableMapOf<String, JSONObject>()
    private val folders = mutableMapOf<String, String>()
    private val queue = DownloadQueue()
    private val dir = File(context.filesDir, "episodes")
    // A recreated activity must not race a finishing write from its predecessor.
    private companion object {
        const val APP = "app"
        val worker = Executors.newSingleThreadExecutor()
    }
    /** Whether the last contact with the PC worked. Null before the first try. */
    private var online: Boolean? = null
    private val cache = File(context.filesDir, "pc-library.json")
    private var catalog = emptyMap<String, JSONObject>()
    @Volatile private var stop = false
    @Volatile private var closed = false
    @Volatile private var call: Cancel? = null

    @Volatile private var smart = limits.getBoolean("smart", true)
    /** PC series, the last watched first. */
    @Volatile private var recent = emptyList<String>()
    @Volatile private var watching: Watching? = null
    /** Set when the running download may no longer be the most urgent one. */
    @Volatile private var reconsider = false

    /** Only for the worker, which owns the catalog. */
    private fun plan() = queue.plan(catalog, smart, recent, watching)

    /** Null once the player closes. The running download then finishes before the usual order returns. */
    fun watch(now: Watching?) {
        if (watching == now) return
        watching = now
        reconsider = now != null
    }

    private fun state(message: String = "") = JSONObject().put("type", "transfer")
        .put("message", message).put("online", online).put("targets", JSONObject(targets.toMap()))
        .put("queued", JSONArray(plan()))

    private fun saved(): List<JSONObject> = dir.listFiles().orEmpty().mapNotNull { metadata ->
        val id = metadata.nameWithoutExtension
        if (metadata.extension != "json" || !pcId.matches(id)) return@mapNotNull null
        runCatching {
            val item = JSONObject(metadata.readText())
            require(item.getString("id") == id)
            val complete = File(dir, id).let { it.isFile && it.length() == item.getLong("size") }
            item.put("complete", complete).put("bytes", File(dir, if (complete) id else "$id.part").length())
        }.getOrNull()
    }

    private fun storage() {
        if (closed) return
        dir.mkdirs()
        val app = JSONObject().put("id", APP).put("name", "App storage").put("volume", "primary").put("status", "ready")
            .put("free", dir.usableSpace).put("total", dir.totalSpace).put("used", saved().sumOf { it.getLong("bytes") })
        val folders = runCatching { library().locations() }.getOrDefault(emptyList())
        val list = JSONArray()
        for (item in listOf(app) + folders) list.put(item.put("budget", budget(item.getString("id")))
            .put("reserve", reserve(item.getString("volume"))))
        emit(streams.state())
        val ready = folders.filter { it.getString("status") == "ready" }.map { it.getString("id") }
        emit(JSONObject().put("type", "storage").put("locations", list).put("partials", partials(ready))
            .put("destination", limits.getString("destination", APP))
            .put("smart", smart).put("skipWatched", limits.getBoolean("skipWatched", false)))
    }

    /** Unfinished downloads on drives. Without an item, the PC no longer has that exact file. */
    private fun partials(ready: List<String>): JSONArray {
        val found = runCatching { library().partials() }.getOrDefault(emptyList()).filter { it.folder in ready }
        val items = if (found.isEmpty()) emptyMap() else catalog.values.associateBy { Portable.partial(it.getString("id")) }
        return JSONArray(found.map { JSONObject().put("location", it.folder).put("doc", it.doc.id).put("folder", it.dir)
            .put("bytes", it.doc.size).put("item", items[it.doc.name]) })
    }

    /** Capacity, connections and access may have changed outside the app. */
    fun refreshStorage() {
        if (!closed) worker.execute { storage() }
    }

    private fun report(message: String = "") {
        emit(state(message).put("saved", JSONArray(saved())))
    }

    fun restore() = worker.execute {
        dir.mkdirs()
        val items = saved()
        if (closed) return@execute
        restoreIndex(items.filter { it.getBoolean("complete") }.map { it to File(dir, it.getString("id")) })
        emit(state().put("saved", JSONArray(items)))
        // Browse the last known PC library while the PC is away.
        if (cache.isFile) runCatching { browse(JSONObject(cache.readText())) }
            .onFailure { Log.w("Downloads", "Cannot read cached PC library", it) }
        storage()
    }

    private fun browse(response: JSONObject) {
        val list = response.getJSONArray("files")
        catalog = (0 until list.length()).map { list.getJSONObject(it) }
            .associateBy { it.getString("id").also { id -> require(pcId.matches(id)) } }
        val info = response.getJSONArray("series")
        seriesInfo.clear()
        for (i in 0 until info.length()) info.getJSONObject(i).let { seriesInfo[it.getString("series")] = it }
        onBrowse(response)
        emit(state().put("catalog", list).put("series", info).put("categories", response.getJSONArray("categories")))
    }

    private fun request(path: String, expected: Int? = null, retry: (Int) -> Unit = {}): ByteArray =
        retryTransfer({ closed || (expected != null && stop) }, notify = retry) {
            source?.invoke(path, expected) ?: requestOnce(path, expected)
        }

    private fun requestOnce(path: String, expected: Int? = null, detect: Boolean = false, token: String? = null): ByteArray {
        val headers = mutableMapOf<String, String>()
        if (token != null) {
            require(token.matches(Regex("[0-9a-f]{64}")))
            headers["X-Anime-Action"] = "trash"
            headers["X-Confirm-Series"] = token
        }
        if (detect) headers["X-Anime-Action"] = "detect"
        val cancel = Cancel()
        call = cancel
        try {
            val reply = link.request(Request(path, expected ?: (16 * 1024 * 1024), post = headers.isNotEmpty(), headers = headers), cancel)
            when (reply.code) {
                422 -> error("At least two episodes are needed on the PC.")
                423 -> error("Analysis is in progress. Try again later.")
                403 -> error("The PC doesn’t let this device do that. Update Kinokoi on the PC.")
                409 -> error("File changed on the PC. Refresh the list.")
                200 -> Unit
                in 500..599 -> throw IOException("PC returned ${reply.code}")
                else -> error("PC returned ${reply.code}. Refresh the list.")
            }
            require(if (expected != null) reply.body.size == expected else reply.body.size >= 2)
            if (expected != null) try {
                verifyChunk(reply.body, reply["x-chunk-sha256"] ?: "")
            } catch (e: IllegalArgumentException) { throw IOException("Chunk verification failed", e) }
            return reply.body
        } finally { call = null }
    }

    /** Drops everything that only the paired PC could serve. Downloads and partial files stay. */
    fun forgetPc() {
        stop = true
        disconnect()
        worker.execute {
            if (closed) return@execute
            queue.clear()
            targets.clear()
            catalog = emptyMap()
            seriesInfo.clear()
            cache.delete()
            online = null
            emit(state().put("catalog", JSONArray()).put("series", JSONArray()).put("saved", JSONArray(saved())))
        }
    }

    private var running = false

    private inner class Move(val source: File, val number: Int, val total: Int) {
        fun checkRunning() {
            if (stop || closed) throw IOException("Stopped")
        }

        fun progress(bytes: Long, message: String = "") {
            checkRunning()
            emit(state(message).put("moving", true).put("active", source.name).put("bytes", bytes)
                .put("number", number).put("total", total))
        }

        // A matching filename and length alone are never enough to discard the private copy.
        fun verify(tree: Tree, doc: Tree.Doc): String {
            val size = source.length()
            progress(size, "Verifying copy…")
            val digest = MessageDigest.getInstance("SHA-256")
            source.inputStream().use { local ->
                tree.hold(doc.id, "r").use { held ->
                    val drive = java.io.FileInputStream(held.file.fileDescriptor).channel
                    check(drive.size() == size) { "Incomplete copy. Original kept." }
                    var offset = 0L
                    while (offset < size) {
                        checkRunning()
                        val count = minOf(CHUNK.toLong(), size - offset).toInt()
                        val bytes = drive.range(offset, count)
                        check(bytes.contentEquals(local.channel.range(offset, count))) {
                            "Drive contents differ. Original kept. Check the conflicting file or unfinished download."
                        }
                        digest.update(bytes)
                        offset += count
                    }
                }
            }
            return Portable.hex(digest.digest())
        }
    }

    private fun moveDownloads(message: JSONObject) {
        val location = message.getString("location")
        val ids = message.getJSONArray("ids")
        val selected = (0 until ids.length()).map { ids.getString(it) }.toSet()
        val items = saved().filter { it.getBoolean("complete") && it.getString("id") in selected }
        check(items.isNotEmpty() && items.size == selected.size) { "Select completed downloads in app storage." }
        for ((i, item) in items.withIndex()) {
            val id = item.getString("id")
            val move = Move(File(dir, id), i + 1, items.size)
            move.progress(0)
            transferTo(item, location, move)
            move.checkRunning()
            check(move.source.delete()) { "Copied to drive, but couldn’t remove the app copy." }
            index(item, null)
            File(dir, "$id.json").delete()
        }
        report("Moved to drive")
        storage()
    }

    fun handle(message: JSONObject) {
        val action = message.getString("action")
        if (action == "stopDownloads") {
            stop = true
            disconnect()
            return
        }
        // The worker may be busy downloading, and these are about what it does next.
        if (action == "recent") {
            val list = message.getJSONArray("series")
            recent = (0 until list.length()).map { list.getString(it) }
            return
        }
        if (action == "smart") {
            smart = message.getBoolean("enabled")
            limits.edit().putBoolean("smart", smart).apply()
            reconsider = true
        }
        if (action == "moveDownloads") stop = false
        if (action == "download") synchronized(queue) {
            val ids = message.getJSONArray("ids")
            val pending = queue.snapshot().second
            val target = message.optString("location").ifEmpty { limits.getString("destination", APP)!! }
            for (i in 0 until ids.length()) if (ids.getString(i) !in pending) targets[ids.getString(i)] = target
            queue.add((0 until ids.length()).map { ids.getString(it) })
            if (running) return
            running = true
            stop = false
        }
        worker.execute {
            if (closed) return@execute
            try {
                when (action) {
                    "removal" -> {
                        val id = message.getString("id")
                        require(pcId.matches(id))
                        val token = if (message.has("token")) message.getString("token") else null
                        val result = JSONObject(String(requestOnce("/pc/removal/$id", token = token), Charsets.UTF_8))
                        emit(result.put("type","removal").put("id",id))
                    }
                    "analysis" -> {
                        val id = message.getString("id")
                        require(pcId.matches(id))
                        val response = JSONObject(String(requestOnce("/pc/op-ed/$id",
                            detect = message.getBoolean("start")), Charsets.UTF_8))
                        emit(response.put("type","analysis").put("id",id))
                    }
                    "pc" -> {
                        // The check at startup shouldn't hold up downloads while the PC is away.
                        if (source == null) {
                            val cancel = Cancel()
                            call = cancel
                            try { link.hello(cancel) } finally { call = null }
                        }
                        val text = String(if (message.optBoolean("quiet")) source?.invoke("/pc/browse", null) ?: requestOnce("/pc/browse")
                            else request("/pc/browse"), Charsets.UTF_8)
                        online = true
                        browse(JSONObject(text))
                        val tmp = File(cache.path + ".tmp")
                        tmp.writeText(text)
                        tmp.renameTo(cache)
                        storage()
                    }
                    "download" -> {
                        while (!closed && !stop) {
                            reconsider = false
                            val id = synchronized(queue) {
                                plan().firstOrNull() ?: run { running = false; null }
                            } ?: break
                            val item = catalog[id] ?: error("Episode unavailable. Clear the queue and refresh the PC list.")
                            val target = targets[id] ?: APP
                            streams.writing.add(id)
                            try {
                                if (target == APP) transfer(item) else transferTo(item, target)
                            } catch (_: Switched) {
                                storage()
                                continue
                            } finally {
                                streams.partial.remove(id)
                                streams.written.remove(id)
                                streams.writing.remove(id)
                            }
                            queue.finish(id, item.getString("series"))
                            targets.remove(id)
                            storage()
                        }
                        if (stop || closed) synchronized(queue) { running = false }
                        report(if (stop) "Paused" else "Saved to Library")
                        if (stop) storage()
                    }
                    "moveDownloads" -> moveDownloads(message)
                    "clearQueue" -> {
                        queue.clear()
                        targets.clear()
                        report("Queue cleared. Partial downloads kept.")
                    }
                    "storage" -> {
                        val max = message.getLong("budget")
                        val min = message.getLong("reserve")
                        require(max >= 0 && min >= 0)
                        val id = message.getString("id")
                        val volume = if (id == APP) "primary" else library().tree(id)?.volume ?: error("Folder not found")
                        limits.edit().putLong(if (id == APP) "budget" else "budget:$id", max)
                            .putLong(if (volume == "primary") "reserve" else "reserve:$volume", min).apply()
                        storage()
                    }
                    "destination" -> {
                        val id = message.getString("id")
                        require(id == APP || library().tree(id) != null)
                        limits.edit().putString("destination", id).apply()
                        storage()
                    }
                    "smart" -> {
                        storage()
                        report()
                    }
                    "skipWatched" -> {
                        limits.edit().putBoolean("skipWatched", message.getBoolean("enabled")).apply()
                        storage()
                    }
                    "removePartial" -> {
                        library().deletePartial(message.getString("location"), message.getString("doc"))
                        report("Unfinished download removed")
                        storage()
                    }
                    "removeDownload" -> {
                        val ids = message.getJSONArray("ids")
                        val targets = (0 until ids.length()).map { ids.getString(it) }.toSet()
                        val items = saved().filter { it.getString("id") in targets }
                        for (item in items) {
                            val id = item.getString("id")
                            for (name in listOf(id, "$id.part", "$id.json")) {
                                val file = File(dir, name)
                                if (file.exists() && !file.delete()) error("Cannot remove download")
                            }
                            queue.finish(id)
                            streams.saved.remove(id)
                        }
                        val kept = saved().filter { it.getBoolean("complete") }
                        restoreIndex(kept.map { it to File(dir, it.getString("id")) })
                        report("Removed from this device")
                        storage()
                    }
                }
            } catch (e: Exception) {
                if (action == "moveDownloads") stop = false
        if (action == "download") synchronized(queue) { running = false }
                if (action == "analysis" || action == "removal") {
                    emit(JSONObject().put("type",action).put("state","failed").put("id",message.getString("id"))
                        .put("message", if (e is IllegalStateException) e.message else "Couldn’t reach the PC. Refresh the library to see what happened."))
                    return@execute
                }
                if (action == "removeDownload") {
                    restore()
                    emit(JSONObject().put("type","error").put("message","Some downloads could not be removed. Check Data & Storage."))
                }
                Log.w("Downloads", "Transfer failed", e)
                if (action == "pc") {
                    online = false
                    if (message.optBoolean("quiet")) { report(); return@execute }
                }
                report(when {
                    action == "moveDownloads" -> when {
                        stop -> "Move stopped. Completed moves stay on the drive."
                        e is IllegalStateException -> e.message ?: "Move failed"
                        else -> "Move failed. Check the drive and try again."
                    }
                    stop && action == "download" -> "Paused. Select unfinished episodes to resume."
                    action == "removePartial" -> "Couldn’t remove the unfinished download. Check that the drive is connected."
                    e is IllegalStateException -> e.message ?: "Transfer failed"
                    e is Unreachable -> e.message ?: "Couldn’t reach your PC."
                    e is IllegalArgumentException -> "Verification failed. Refresh and retry."
                    e is java.net.SocketTimeoutException -> "The PC took too long to answer. Try again."
                    e is IOException && e.message?.startsWith("PC returned") == true -> "${e.message} after retries. Check the PC library."
                    e is IOException && e.message == "Chunk verification failed" -> "Verification failed after retries. Resume to try again."
                    else -> "The connection or the storage failed. Check both, then retry."
                })
                if (action == "download" || action == "moveDownloads" || action == "removePartial") storage()
            }
        }
    }

    private fun progress(id: String, offset: Long, text: String = "") {
        val (done, pending) = queue.snapshot()
        emit(state(text).put("active", id).put("bytes", offset)
            .put("number", done + 1).put("total", done + pending.size))
    }

    private fun FileChannel.range(start: Long, length: Int): ByteArray {
        val bytes = ByteBuffer.allocate(length)
        while (bytes.hasRemaining()) check(read(bytes, start + bytes.position()) > 0)
        return bytes.array()
    }

    private fun copyChunks(id: String, size: Long, input: FileChannel, output: FileChannel, digest: MessageDigest?) {
        fun paused() { if (stop || closed) throw IOException("Paused") }
        // Only publish complete verified ranges. Independent positional reads never move the writer.
        downloadTo(input, output, size, digest, ::paused) { offset, count ->
            paused()
            if (reconsider) {
                reconsider = false
                if (plan().firstOrNull() != id) throw Switched()
            }
            streams.partial[id] = { start, length ->
                if (start + length > offset) null else runCatching { input.range(start,length) }.getOrNull()
            }
            streams.written[id] = offset
            progress(id, offset)
            streams.download(id, offset, count) {
                request("/pc/episode/$id/$offset", count) { attempt -> progress(id, offset, "Retrying chunk · $attempt/3") }
            }
        }
    }

    private fun transfer(item: JSONObject) {
        val id = item.getString("id")
        val size = item.getLong("size")
        val destination = File(dir, id)
        fun complete() = streams.downloaded(id) { start, length ->
            runCatching { destination.inputStream().use { it.channel.range(start,length) } }.getOrNull()
        }
        if (destination.exists()) {
            check(destination.length() == size) { "Damaged download. Remove it in Data & Storage and retry." }
            return complete()
        }
        val partial = File(dir, "$id.part")
        val used = saved().sumOf { it.getLong("bytes") }
        checkSpace(dir.usableSpace, used, size - partial.length(), budget(APP), reserve("primary"))
        val metadata = File(dir, "$id.json")
        if (!metadata.exists()) {
            val tmp = File(dir, "$id.tmp")
            tmp.writeText(item.toString())
            check(tmp.renameTo(metadata)) { "Cannot save download details." }
        }
        RandomAccessFile(partial, "rw").use {
            copyChunks(id, size, it.channel, it.channel, null)
        }
        check(partial.renameTo(destination)) { "Cannot finish download." }
        complete()
        index(item, destination)
        val (done, pending) = queue.snapshot()
        emit(state().put("saved", JSONArray(saved())).put("active", id).put("bytes", size)
            .put("number", done + 1).put("total", done + pending.size))
    }

    /** Finds or makes the series folder. A folder keeps its identity when the user renames it. */
    private fun seriesFolder(tree: Tree, info: JSONObject): Pair<Tree.Doc, JSONObject?> {
        val id = info.getString("id")
        val name = Portable.folder(info.getString("series"))
        val dirs = tree.children(tree.root).filter { it.dir && !it.name.startsWith(".") }
        fun text(d: Tree.Doc) = tree.manifestText(tree.children(d.id))
        fun mine(d: Tree.Doc) = text(d)?.let(Portable::parse)?.takeIf { it.seriesId == id }?.json
        val cached = folders[tree.uri.toString() + id]
        val likely = dirs.filter { it.id == cached || Portable.same(it.name, name) || Portable.same(it.name, Portable.taken(name, id)) }
        for (d in likely + (dirs - likely.toSet())) mine(d)?.let { return d to it }
        val clash = dirs.find { Portable.same(it.name, name) }
        if (clash != null && text(clash) == null) return clash to null
        return tree.create(tree.root, if (clash == null) name else Portable.taken(name, id), dir = true) to null
    }

    /** Writes the shared disk format, so a drive filled here reads the same as one filled by the PC. */
    private fun transferTo(item: JSONObject, location: String, move: Move? = null) {
        val tree = library().tree(location) ?: error("That folder is no longer in the app. Clear the queue and pick another.")
        if (move != null) check(tree.removable) { "Choose an added folder on a removable drive." }
        fun ready() = when (tree.status()) {
            Tree.Status.READY -> Unit
            Tree.Status.DISCONNECTED -> error("The drive for this download is not connected. Reconnect it, then resume.")
            else -> error("Allow changes to this folder in Data & Storage, then resume.")
        }
        ready()
        try {
            copyTo(tree, item, location, move)
        } catch (e: Exception) {
            if (!stop && !closed && e !is Switched) ready()
            throw e
        }
    }

    private fun copyTo(tree: Tree, item: JSONObject, location: String, move: Move?) {
        val series = item.getString("series")
        val key = item.optString("seriesId")
        val info = seriesInfo[series]?.takeIf { it.has("id") && (key.isEmpty() || it.getString("id") == key) }
            ?: if (move != null && key.isNotEmpty()) JSONObject().put("series", series).put("id", key)
            else error("Refresh the PC library, then resume.")
        val (folder, manifest) = seriesFolder(tree, info)
        folders[tree.uri.toString() + info.getString("id")] = folder.id
        try {
            copyInto(tree, folder, manifest, info, item, location, move)
        } finally {
            runCatching { library().checkPartials(location, tree, folder.id, folder.name) }
        }
    }

    private fun copyInto(tree: Tree, folder: Tree.Doc, manifest: JSONObject?, info: JSONObject, item: JSONObject, location: String, move: Move?) {
        val id = item.getString("id")
        val size = item.getLong("size")
        val kids = tree.children(folder.id)
        val name = Portable.file(item.getString("name"))
        val other = Portable.otherRelease(name, id)
        val clash = kids.find { Portable.same(it.name, name) }
        var file = kids.find { !it.dir && it.size == size && (Portable.same(it.name, name) || Portable.same(it.name, other)) }
        var sha = file?.let { move?.verify(tree, it) }
        if (file == null) {
            var partial = kids.find { !it.dir && it.name == Portable.partial(id) }
            // Unknown capacity still downloads. A full drive then fails on write and keeps the partial.
            tree.space()?.let {
                val used = library().locations().find { l -> l.getString("id") == location }?.getLong("used") ?: 0
                checkSpace(it.free, used, size - (partial?.size ?: 0), budget(location), reserve(tree.volume))
            }
            partial = partial ?: tree.create(folder.id, Portable.partial(id))
            val digest = MessageDigest.getInstance("SHA-256")
            // A held file can't be shortened, so do that first.
            tree.open(partial.id, "rw").use { fd -> java.io.FileOutputStream(fd.fileDescriptor).use { trim(it.channel, size) } }
            tree.hold(partial.id, "rw").use { held ->
                val fd = held.file
                val input = java.io.FileInputStream(fd.fileDescriptor)
                val output = java.io.FileOutputStream(fd.fileDescriptor)
                if (move == null) copyChunks(id, size, input.channel, output.channel, digest)
                else move.source.inputStream().use { local ->
                    downloadTo(input.channel, output.channel, size, null, move::checkRunning) { at, count ->
                        move.progress(at)
                        local.channel.range(at, count)
                    }
                }
            }
            check(tree.find(partial.id)?.size == size) { "The drive didn’t keep the whole file. Try again." }
            sha = move?.verify(tree, partial) ?: Portable.hex(digest.digest())
            file = tree.rename(partial.id, if (clash == null) name else other)
        }
        val next = Portable.merge(manifest, info, item, file.name, sha)
        val art = info.optString("poster")
        if (art.isNotEmpty() && (next.optString("coverId") != art || kids.none { it.name == Portable.COVER })) runCatching {
            poster(art, move == null)?.let {
                tree.replace(folder.id, Portable.COVER, ".cover.tmp", it)
                next.put("cover", Portable.COVER).put("coverId", art)
            }
        }.onFailure { Log.w("Downloads", "Cannot save cover", it) }
        val json = next.toString(1)
        val bytes = json.toByteArray()
        if (move != null) {
            move.checkRunning()
            check(bytes.size <= Portable.MAX_MANIFEST) { "Series metadata is too large. Original kept." }
        }
        tree.replace(folder.id, Portable.MANIFEST, Portable.STAGED, bytes)
        val doc = file.id
        if (move != null) {
            check(tree.manifestText(tree.children(folder.id)) == json &&
                tree.find(doc)?.size == size && tree.status() == Tree.Status.READY) {
                "Couldn’t confirm the finished copy. Original kept."
            }
        }
        streams.downloaded(id) { start, length ->
            runCatching {
                tree.hold(doc, "r").use { held ->
                    java.io.FileInputStream(held.file.fileDescriptor).channel.range(start,length)
                }
            }.getOrNull()
        }
        indexSeries(location, folder.id, folder.name)
        if (move != null) return
        val (done, pending) = queue.snapshot()
        emit(state().put("active", id).put("bytes", size).put("number", done + 1).put("total", done + pending.size))
    }

    fun close() {
        closed = true
        stop = true
        disconnect()
    }

    private fun disconnect() {
        call?.let { running -> kotlin.concurrent.thread { running.cancel() } }
    }
}
