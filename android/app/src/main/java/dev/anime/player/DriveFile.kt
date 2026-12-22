package dev.anime.player

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Uri
import android.os.Binder
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Parcelable
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.system.ErrnoException
import android.system.OsConstants
import android.util.Log
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** The drive behind an open file went away. */
internal class DriveLostException : IOException("Drive disconnected")

/**
 * A file that stays open for a long time. Android kills every process with an open file on a drive
 * that is unplugged, so files on removable drives are held by [DriveService] in its own process.
 * This process only gets a proxy, whose reads and writes fail once the drive is gone.
 */
internal class DriveFile private constructor(
    private val context: Context,
    val file: ParcelFileDescriptor,
    private val link: Link?
) : AutoCloseable {
    val proxied get() = link != null
    val lost get() = link?.lost == true

    override fun close() {
        try { file.close() } finally { link?.let { context.unbindService(it) } }
    }

    private class Link : ServiceConnection {
        val binder = CompletableFuture<IBinder>()
        @Volatile var lost = false
        override fun onServiceConnected(name: ComponentName, service: IBinder) { binder.complete(service) }
        override fun onServiceDisconnected(name: ComponentName) { lost = true }
        override fun onNullBinding(name: ComponentName) { binder.completeExceptionally(IOException("No binder")) }
    }

    companion object {
        /** Blocks for the connection, which arrives on the main thread. Never call it from there. */
        fun open(context: Context, uri: Uri, mode: String): DriveFile {
            val app = context.applicationContext
            if (removable(uri)) {
                val link = Link()
                try {
                    if (!app.bindService(Intent(app, DriveService::class.java), link, Context.BIND_AUTO_CREATE))
                        throw IOException("Cannot start the drive process")
                    return DriveFile(app, request(link.binder.get(5, TimeUnit.SECONDS), uri, mode), link)
                } catch (e: Exception) {
                    // Opening directly still works, or reports what is really wrong with the file.
                    Log.w("DriveFile", "Cannot use the drive process", e)
                    runCatching { app.unbindService(link) }
                }
            }
            return DriveFile(app, app.contentResolver.openFileDescriptor(uri, mode) ?: throw FileNotFoundException(), null)
        }

        internal fun removable(uri: Uri): Boolean = uri.authority == "com.android.externalstorage.documents" &&
            runCatching { DocumentsContract.getDocumentId(uri).substringBefore(':') }.getOrNull() !in listOf(null, "primary", "home")

        private fun request(binder: IBinder, uri: Uri, mode: String): ParcelFileDescriptor {
            val data = Parcel.obtain()
            val reply = Parcel.obtain()
            try {
                data.writeString(uri.toString())
                data.writeString(mode)
                if (!binder.transact(DriveService.OPEN, data, reply, 0)) throw IOException("Drive process refused the file")
                reply.readException()
                return ParcelFileDescriptor.CREATOR.createFromParcel(reply)
            } finally {
                data.recycle()
                reply.recycle()
            }
        }
    }
}

/** Runs in the ":drive" process, which Android may kill at any time. Keep no other state here. */
class DriveService : Service() {
    private val binder = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (code != OPEN || reply == null) return super.onTransact(code, data, reply, flags)
            val file = try {
                open(Uri.parse(data.readString()), data.readString()!!)
            } catch (e: Exception) {
                Log.w("DriveService", "Cannot open file", e)
                reply.writeException(IllegalStateException(e.toString()))
                return true
            }
            reply.writeNoException()
            file.writeToParcel(reply, Parcelable.PARCELABLE_WRITE_RETURN_VALUE)
            return true
        }
    }

    override fun onBind(intent: Intent): IBinder = binder

    private fun open(uri: Uri, mode: String): ParcelFileDescriptor {
        val source = contentResolver.openFileDescriptor(uri, mode) ?: throw FileNotFoundException()
        val thread = HandlerThread("drive-file").apply { start() }
        try {
            return getSystemService(StorageManager::class.java).openProxyFileDescriptor(
                ParcelFileDescriptor.parseMode(mode), DriveProxy(source) { thread.quitSafely() }, Handler(thread.looper))
        } catch (e: Exception) {
            source.close()
            thread.quitSafely()
            throw e
        }
    }

    internal companion object { const val OPEN = IBinder.FIRST_CALL_TRANSACTION }
}

internal class DriveProxy(private val source: ParcelFileDescriptor, private val released: () -> Unit) : ProxyFileDescriptorCallback() {
    private val input: FileChannel = FileInputStream(source.fileDescriptor).channel
    private val output: FileChannel by lazy { FileOutputStream(source.fileDescriptor).channel }

    private fun <T> io(action: () -> T): T = try { action() } catch (e: IOException) {
        throw ErrnoException("drive", (e.cause as? ErrnoException)?.errno ?: OsConstants.EIO, e)
    }

    override fun onGetSize(): Long = io { input.size() }

    /** A short read means the end of the file, so fill the request. */
    override fun onRead(offset: Long, size: Int, data: ByteArray): Int = io {
        val buffer = ByteBuffer.wrap(data, 0, size)
        while (buffer.hasRemaining()) if (input.read(buffer, offset + buffer.position()) < 0) break
        buffer.position()
    }

    override fun onWrite(offset: Long, size: Int, data: ByteArray): Int = io {
        val buffer = ByteBuffer.wrap(data, 0, size)
        while (buffer.hasRemaining()) output.write(buffer, offset + buffer.position())
        size
    }

    override fun onFsync() = io { output.force(false) }

    override fun onRelease() {
        try { source.close() } catch (e: IOException) { Log.w("DriveService", "Cannot close file", e) } finally { released() }
    }
}
