package dev.anime.player

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.system.ErrnoException
import android.system.OsConstants
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.Future

/** One verified chunk and one read ahead. A seek drops speculative work. */
internal class StreamReader(val size: Long, private val load: (Long, Int, Cancel) -> ByteArray) : AutoCloseable {
    private val worker = Executors.newSingleThreadExecutor()
    private class Pending(val offset: Long, val cancel: Cancel, val result: Future<ByteArray>)
    private var pending: Pending? = null
    private var closed = false
    private var start = -1L
    private var bytes = ByteArray(0)

    @Synchronized private fun fetch(offset: Long): Pending {
        check(!closed)
        pending?.let {
            if (it.offset == offset) return it
            it.cancel.cancel()
            it.result.cancel(true)
        }
        val count = minOf(CHUNK.toLong(), size - offset).toInt()
        val cancel = Cancel()
        val task = worker.submit<ByteArray> {
            cancel.check()
            load(offset, count, cancel).also { if (it.size != count) throw IOException("Incomplete chunk") }
        }
        return Pending(offset, cancel, task).also { pending = it }
    }

    /** Serialized by the proxy handler. Close must never wait for a network read. */
    fun read(offset: Long, count: Int, output: ByteArray): Int {
        require(offset >= 0 && count in 0..output.size)
        if (offset >= size || count == 0) return 0
        val length = minOf(count.toLong(), size - offset).toInt()
        var done = 0
        while (done < length) {
            val pos = offset + done
            val base = pos - pos % CHUNK
            if (base != start) {
                val chunk = fetch(base)
                bytes = chunk.result.get()
                start = base
                synchronized(this) { if (pending === chunk) pending = null }
            }
            val index = (pos - start).toInt()
            val n = minOf(length - done, bytes.size - index)
            bytes.copyInto(output, done, index, index + n)
            done += n
            if (index + n >= CHUNK / 2 && size - start > CHUNK) fetch(start + CHUNK)
        }
        return done
    }

    @Synchronized override fun close() {
        closed = true
        pending?.cancel?.cancel()
        pending?.result?.cancel(true)
        worker.shutdownNow()
    }
}

internal class PcStream(context: Context, link: PcLink, id: String, size: Long) : AutoCloseable {
    private val reader = openStream(link, id, size)
    private val thread = HandlerThread("PC stream").apply { start() }
    @Volatile var failed = false
        private set
    private val proxy = object : ProxyFileDescriptorCallback() {
        override fun onGetSize() = reader.size
        override fun onRead(offset: Long, size: Int, data: ByteArray): Int = try {
            reader.read(offset, size, data)
        } catch (e: Exception) {
            failed = true
            throw ErrnoException("read", OsConstants.EIO, e)
        }
        override fun onRelease() { reader.close(); thread.quitSafely() }
    }
    val file: ParcelFileDescriptor = try {
        context.getSystemService(StorageManager::class.java).openProxyFileDescriptor(
            ParcelFileDescriptor.MODE_READ_ONLY, proxy, Handler(thread.looper))
    } catch (e: Exception) {
        reader.close()
        thread.quitSafely()
        throw e
    }

    fun cancel() = reader.close()
    override fun close() { cancel(); file.close() }
}

internal fun openStream(link: PcLink, id: String, size: Long): StreamReader {
    require(pcId.matches(id) && size > 0)
    return StreamReader(size) { offset, expected, cancel ->
        val reply = link.request(Request("/pc/episode/$id/$offset", expected), cancel)
        if (reply.code != 200) throw IOException("PC returned ${reply.code}")
        verifyChunk(reply.body, reply["x-chunk-sha256"] ?: "")
        reply.body
    }
}
