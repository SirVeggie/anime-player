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

internal class Downloads(
    context: Context,
    private val emit: (JSONObject) -> Unit,
    private val onBrowse: (JSONObject) -> Unit,
    private val restoreIndex: (List<Pair<JSONObject, File>>) -> Unit,
    private val index: (JSONObject, File?) -> Unit,
) {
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

    private fun request(path: String, expected: Int? = null): ByteArray {
        val client = URL(BuildConfig.UPDATE_URL + path).openConnection() as HttpsURLConnection
        connection = client
        try {
            client.sslSocketFactory = PrivateServer.tls
            client.instanceFollowRedirects = false
            client.useCaches = false
            client.connectTimeout = 10000
            client.readTimeout = 45000
            client.setRequestProperty("Accept-Encoding", "identity")
            when (client.responseCode) {
                403 -> error("This device is not allowed on the PC.")
                409 -> error("File changed on the PC. Refresh the list.")
                200 -> Unit
                else -> throw IOException("PC returned ${client.responseCode}")
            }
            val length = client.contentLength
            require(if (expected != null) length == expected else length in 2..16*1024*1024)
            val data = ByteArray(length)
            java.io.DataInputStream(client.inputStream).use { it.readFully(data) }
            if (expected != null) verifyChunk(data, client.getHeaderField("X-Chunk-SHA256") ?: "")
            return data
        } finally {
            client.disconnect()
            connection = null
        }
    }

    fun handle(message: JSONObject) {
        val action = message.getString("action")
        if (action == "stopDownloads") {
            stop = true
            disconnect()
            return
        }
        worker.execute {
            if (closed) return@execute
            try {
                when (action) {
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
                        stop = false
                        val ids = message.getJSONArray("ids")
                        for (i in 0 until ids.length()) {
                            if (closed || stop) break
                            val item = catalog.getValue(ids.getString(i))
                            transfer(item, i+1, ids.length())
                        }
                        report(if (stop) "Paused. Select unfinished episodes to resume." else "Saved to Library")
                    }
                    "removeDownload" -> {
                        val id = message.getString("id")
                        val item = saved().first { it.getString("id") == id }
                        for (name in listOf(id, "$id.part", "$id.json")) {
                            val file = File(dir, name)
                            if (file.exists() && !file.delete()) throw IOException("Cannot remove download")
                        }
                        index(item, null)
                        report("Removed from this device")
                    }
                }
            } catch (e: Exception) {
                Log.w("Downloads", "Transfer failed", e)
                report(when {
                    stop && action == "download" -> "Paused. Select unfinished episodes to resume."
                    e is IllegalStateException -> e.message ?: "Transfer failed"
                    e is IllegalArgumentException -> "Verification failed. Refresh and retry."
                    else -> "Check Tailscale, PC availability and storage, then retry."
                })
            }
        }
    }

    private fun transfer(item: JSONObject, number: Int, total: Int) {
        val id = item.getString("id")
        val size = item.getLong("size")
        val destination = File(dir, id)
        if (destination.exists()) {
            check(destination.length() == size) { "Damaged download. Remove it from On device and retry." }
            return
        }
        val partial = File(dir, "$id.part")
        check(dir.usableSpace >= size - partial.length() + 128L*1024*1024) { "Not enough storage on this device." }
        val metadata = File(dir, "$id.json")
        if (!metadata.exists()) {
            val tmp = File(dir, "$id.tmp")
            tmp.writeText(item.toString())
            check(tmp.renameTo(metadata)) { "Cannot save download details." }
        }
        downloadFile(partial, size) { offset, count ->
            if (stop || closed) throw IOException("Paused")
            emit(state().put("active", id).put("bytes", offset).put("number", number).put("total", total))
            request("/pc/episode/$id/$offset", count)
        }
        check(partial.renameTo(destination)) { "Cannot finish download." }
        index(item, destination)
        emit(state().put("saved", JSONArray(saved())).put("active", id).put("bytes", size)
            .put("number", number).put("total", total))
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
