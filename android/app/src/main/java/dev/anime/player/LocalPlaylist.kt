package dev.anime.player

import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import kotlin.math.ceil

/** A loopback-only HLS source for mpv. One random capability, one episode.
 * PC credentials stay entirely inside PcLink. No URLs or file paths are proxied. */
internal class LocalPlaylist(private val media: StreamMedia) : AutoCloseable {
    private val cancel = Cancel()
    private val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
    private val token = UUID.randomUUID().toString()
    private val root = "http://127.0.0.1:${server.localPort}/$token/"
    val url = root + "index.m3u8"
    val subtitles = root + "text.ass"
    private val worker = Executors.newFixedThreadPool(3)
    @Volatile var failed = false
        private set
    @Volatile private var text: ByteArray? = null
    val hasSubtitles get() = text != null
    private val duration by lazy { media.duration(cancel) }

    init {
        // Subtitle extraction can be slow. Never make opening or closing the player wait for it.
        worker.execute { text = runCatching { media.subtitles(cancel) }.getOrNull() }
        thread(name="Local playlist",isDaemon=true) {
            while (!server.isClosed) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                try { worker.execute { socket.use { runCatching { serve(it) } } } }
                catch (_: java.util.concurrent.RejectedExecutionException) { socket.close() }
            }
        }
    }

    private fun serve(socket: Socket) {
        socket.soTimeout = 4000
        val input = socket.getInputStream().buffered()
        val line = readLine(input,1024).split(' ')
        if (line.size != 3 || line[0] !in listOf("GET","HEAD") || !line[1].startsWith("/$token/")) return
        val path = line[1].removePrefix("/$token/")
        var remaining = 16384
        while (true) {
            val header = readLine(input,remaining)
            if (header.isEmpty()) break
            remaining -= header.length + 2
        }
        val out = socket.getOutputStream()
        val (mime,bytes) = try {
            when (path) {
                "index.m3u8" -> "application/vnd.apple.mpegurl" to playlist(duration).toByteArray()
                "text.ass" -> "text/x-ssa" to (text ?: return)
                else -> {
                    val n = path.removeSuffix(".ts").toLongOrNull() ?: return
                    if (!path.endsWith(".ts") || n < 0 || n >= ceil(duration/SEGMENT_SECONDS).toLong()) return
                    "video/mp2t" to media.read(n,cancel)
                }
            }
        } catch (_: Exception) {
            if (path != "text.ass") failed = true
            out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
            return
        }
        out.write("HTTP/1.1 200 OK\r\nContent-Type: $mime\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
        if (line[0] == "GET") out.write(bytes)
    }

    override fun close() {
        server.close()
        cancel.cancel()
        worker.shutdownNow()
    }

    companion object {
        fun playlist(duration: Double) = buildString {
            require(duration > 0 && duration <= 86400)
            append("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:$SEGMENT_SECONDS\n")
            for (i in 0 until ceil(duration/SEGMENT_SECONDS).toInt()) {
                val seconds = minOf(SEGMENT_SECONDS.toDouble(), duration-i*SEGMENT_SECONDS)
                append("#EXTINF:$seconds,\n$i.ts\n")
            }
            append("#EXT-X-ENDLIST\n")
        }
    }
}
