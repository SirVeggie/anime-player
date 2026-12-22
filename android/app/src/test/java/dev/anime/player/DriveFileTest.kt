package dev.anime.player

import android.net.Uri
import android.os.ParcelFileDescriptor
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class DriveFileTest {
    private fun document(id: String, authority: String = "com.android.externalstorage.documents") =
        Uri.parse("content://$authority/tree/${Uri.encode(id)}/document/${Uri.encode("$id/a.mkv")}")

    @Test fun onlyRemovableDrivesUseTheDriveProcess() {
        assertTrue(DriveFile.removable(document("1234-ABCD:Anime")))
        assertFalse(DriveFile.removable(document("primary:Anime")))
        assertFalse(DriveFile.removable(document("1234-ABCD:Anime", "com.example.documents")))
        assertFalse(DriveFile.removable(Uri.parse("file:///data/a.mkv")))
    }

    @Test fun proxyReadsAndWritesAtOffsets() {
        val file = File.createTempFile("drive", null)
        file.writeBytes(ByteArray(10) { it.toByte() })
        var released = false
        val proxy = DriveProxy(ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_WRITE)) { released = true }
        val data = ByteArray(8)
        assertEquals(10L, proxy.onGetSize())
        assertEquals(4, proxy.onRead(3, 4, data))
        assertArrayEquals(byteArrayOf(3, 4, 5, 6), data.copyOf(4))
        assertEquals("the end is a short read", 2, proxy.onRead(8, 8, data))
        assertEquals(0, proxy.onRead(10, 8, data))
        assertEquals(3, proxy.onWrite(9, 3, byteArrayOf(7, 7, 7, 1)))
        proxy.onFsync()
        assertEquals(12L, proxy.onGetSize())
        proxy.onRelease()
        assertTrue(released)
        assertArrayEquals(byteArrayOf(8, 7, 7, 7), file.readBytes().copyOfRange(8, 12))
        file.delete()
    }
}
