package dev.anime.player

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection

internal const val CHUNK = 8 * 1024 * 1024
private val pcId = Regex("[1-9][0-9]{0,14}-[a-f0-9]{64}")

internal fun verifyChunk(bytes: ByteArray, sha: String) {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    require(digest.joinToString("") { "%02x".format(it) } == sha) { "Invalid chunk" }
}

// Only complete, verified chunks are durable resume points.
internal fun downloadFile(file: File, size: Long, fetch: (Long, Int) -> ByteArray) {
    require(size > 0)
    RandomAccessFile(file, "rw").use { out ->
        var offset = out.length()
        if (offset > size) offset = 0
        if (offset != size) offset -= offset % CHUNK
        out.setLength(offset)
        out.seek(offset)
        while (offset < size) {
            val count = minOf(CHUNK.toLong(), size - offset).toInt()
            val data = fetch(offset, count)
            require(data.size == count)
            out.write(data)
            out.fd.sync()
            offset += count
        }
    }
}

internal class DownloadQueue {
    private val pending = linkedSetOf<String>()
    private var done = 0

    @Synchronized fun add(ids: List<String>) {
        if (pending.isEmpty()) done = 0
        pending.addAll(ids)
    }
    @Synchronized fun clear() { pending.clear() }
    @Synchronized fun first() = pending.firstOrNull()
    @Synchronized fun finish(id: String) { if (pending.remove(id)) done++ }
    @Synchronized fun snapshot() = done to pending.toList()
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
    check(budget == 0L || remaining <= budget - used) { "Download budget reached. Adjust storage limits in Folders." }
    check(remaining <= free - reserve) { "Not enough free space. Remove downloads or adjust your reserve." }
}

internal class Downloads(
    context: Context,
    private val emit: (JSONObject) -> Unit,
    private val onBrowse: (JSONObject) -> Unit,
    private val restoreIndex: (List<Pair<JSONObject, File>>) -> Unit,
    private val index: (JSONObject, File?) -> Unit,
) {
    private val limits = context.getSharedPreferences("download-limits", Context.MODE_PRIVATE)
    private val budget get() = limits.getLong("budget", 0L)
    private val reserve get() = limits.getLong("reserve", 128L*1024*1024)
    private val queue = DownloadQueue()
    private val dir = File(context.filesDir, "episodes")
    // A recreated activity must not race a finishing write from its predecessor.
    private companion object {
        val worker = Executors.newSingleThreadExecutor()
    }
    private var catalog = emptyMap<String, JSONObject>()
    @Volatile private var stop = false
    @Volatile private var closed = false
    @Volatile private var connection: HttpsURLConnection? = null

    private fun state(message: String = "") = JSONObject().put("type", "transfer")
        .put("message", message).put("free", dir.usableSpace)
        .put("budget", budget).put("reserve", reserve)
        .put("queued", JSONArray(queue.snapshot().second))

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

    private fun report(message: String = "") {
        emit(state(message).put("saved", JSONArray(saved())))
    }

    fun restore() = worker.execute {
        dir.mkdirs()
        val items = saved()
        if (closed) return@execute
        restoreIndex(items.filter { it.getBoolean("complete") }.map { it to File(dir, it.getString("id")) })
        emit(state().put("saved", JSONArray(items)))
    }

    private fun request(path: String, expected: Int? = null, retry: (Int) -> Unit = {}): ByteArray =
        retryTransfer({ closed || (expected != null && stop) }, notify = retry) {
            requestOnce(path, expected)
        }

    private fun requestOnce(path: String, expected: Int? = null, detect: Boolean = false, token: String? = null): ByteArray {
        val client = URL(BuildConfig.UPDATE_URL + path).openConnection() as HttpsURLConnection
        connection = client
        try {
            if (token != null) {
                require(token.matches(Regex("[0-9a-f]{64}")))
                client.requestMethod = "POST"
                client.setRequestProperty("X-Anime-Action", "trash")
                client.setRequestProperty("X-Confirm-Series", token)
            }
            if (detect) {
                client.requestMethod = "POST"
                client.setRequestProperty("X-Anime-Action", "detect")
            }
            client.sslSocketFactory = PrivateServer.tls
            client.instanceFollowRedirects = false
            client.useCaches = false
            client.connectTimeout = 10000
            client.readTimeout = 45000
            client.setRequestProperty("Accept-Encoding", "identity")
            when (client.responseCode) {
                422 -> error("At least two episodes are needed on the PC.")
                423 -> error("Analysis is in progress. Try again later.")
                403 -> error("This device is not allowed on the PC.")
                409 -> error("File changed on the PC. Refresh the list.")
                200 -> Unit
                in 500..599 -> throw IOException("PC returned ${client.responseCode}")
                else -> error("PC returned ${client.responseCode}. Refresh the list.")
            }
            val length = client.contentLength
            require(if (expected != null) length == expected else length in 2..16*1024*1024)
            val data = ByteArray(length)
            java.io.DataInputStream(client.inputStream).use { it.readFully(data) }
            if (expected != null) try {
                verifyChunk(data, client.getHeaderField("X-Chunk-SHA256") ?: "")
            } catch (e: IllegalArgumentException) { throw IOException("Chunk verification failed", e) }
            return data
        } finally {
            client.disconnect()
            connection = null
        }
    }

    private var running = false

    fun handle(message: JSONObject) {
        val action = message.getString("action")
        if (action == "stopDownloads") {
            stop = true
            disconnect()
            return
        }
        if (action == "download") synchronized(queue) {
            val ids = message.getJSONArray("ids")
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
                        val response = JSONObject(String(request("/pc/browse"), Charsets.UTF_8))
                        val list = response.getJSONArray("files")
                        catalog = (0 until list.length()).map { list.getJSONObject(it) }
                            .associateBy { it.getString("id").also { id -> require(pcId.matches(id)) } }
                        onBrowse(response)
                        emit(state().put("catalog", list).put("series", response.getJSONArray("series"))
                            .put("categories", response.getJSONArray("categories")))
                    }
                    "download" -> {
                        while (!closed && !stop) {
                            val id = synchronized(queue) {
                                queue.first() ?: run { running = false; null }
                            } ?: break
                            val item = catalog[id] ?: error("Episode unavailable. Clear the queue and refresh the PC list.")
                            transfer(item)
                            queue.finish(id)
                        }
                        if (stop || closed) synchronized(queue) { running = false }
                        report(if (stop) "Paused" else "Saved to Library")
                    }
                    "clearQueue" -> {
                        queue.clear()
                        report("Queue cleared. Partial downloads kept.")
                    }
                    "storage" -> {
                        val max = message.getLong("budget")
                        val min = message.getLong("reserve")
                        require(max >= 0 && min >= 0)
                        limits.edit().putLong("budget",max).putLong("reserve",min).apply()
                        report("Storage settings saved")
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
                        }
                        val kept = saved().filter { it.getBoolean("complete") }
                        restoreIndex(kept.map { it to File(dir, it.getString("id")) })
                        report("Removed from this device")
                    }
                }
            } catch (e: Exception) {
                if (action == "download") synchronized(queue) { running = false }
                if (action == "analysis" || action == "removal") {
                    emit(JSONObject().put("type",action).put("state","failed").put("id",message.getString("id"))
                        .put("message", if (e is IllegalStateException) e.message else "Check the PC library and Tailscale. The request could not be verified."))
                    return@execute
                }
                if (action == "removeDownload") {
                    restore()
                    emit(JSONObject().put("type","error").put("message","Some downloads could not be removed. Check On device."))
                }
                Log.w("Downloads", "Transfer failed", e)
                report(when {
                    stop && action == "download" -> "Paused. Select unfinished episodes to resume."
                    e is IllegalStateException -> e.message ?: "Transfer failed"
                    e is IllegalArgumentException -> "Verification failed. Refresh and retry."
                    e is java.net.SocketTimeoutException -> "Connection timed out. Check Tailscale and retry."
                    e is IOException && e.message?.startsWith("PC returned") == true -> "${e.message} after retries. Check the PC library."
                    e is IOException && e.message == "Chunk verification failed" -> "Verification failed after retries. Resume to try again."
                    else -> "Check Tailscale, PC availability and storage, then retry."
                })
            }
        }
    }

    private fun progress(id: String, offset: Long, text: String = "") {
        val (done, pending) = queue.snapshot()
        emit(state(text).put("active", id).put("bytes", offset).put("queued", JSONArray(pending))
            .put("number", done + 1).put("total", done + pending.size))
    }

    private fun transfer(item: JSONObject) {
        val id = item.getString("id")
        val size = item.getLong("size")
        val destination = File(dir, id)
        if (destination.exists()) {
            check(destination.length() == size) { "Damaged download. Remove it from On device and retry." }
            return
        }
        val partial = File(dir, "$id.part")
        val used = saved().sumOf { it.getLong("bytes") }
        checkSpace(dir.usableSpace, used, size - partial.length(), budget, reserve)
        val metadata = File(dir, "$id.json")
        if (!metadata.exists()) {
            val tmp = File(dir, "$id.tmp")
            tmp.writeText(item.toString())
            check(tmp.renameTo(metadata)) { "Cannot save download details." }
        }
        downloadFile(partial, size) { offset, count ->
            if (stop || closed) throw IOException("Paused")
            progress(id, offset)
            request("/pc/episode/$id/$offset", count) { attempt ->
                progress(id, offset, "Retrying chunk · $attempt/3")
            }
        }
        check(partial.renameTo(destination)) { "Cannot finish download." }
        index(item, destination)
        val (done, pending) = queue.snapshot()
        emit(state().put("saved", JSONArray(saved())).put("active", id).put("bytes", size)
            .put("number", done + 1).put("total", done + pending.size))
    }

    fun close() {
        closed = true
        stop = true
        disconnect()
    }

    private fun disconnect() {
        connection?.let { client -> kotlin.concurrent.thread { client.disconnect() } }
    }
}
