package dev.anime.player

import android.net.Uri
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.IOException

class ChunkTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun interruptedDownloadRestartsAtVerifiedBoundary() {
        val f = folder.newFile()
        val size = CHUNK + 3L
        assertThrows(IOException::class.java) {
            downloadFile(f, size) { offset, count ->
                if (offset > 0) throw IOException("offline")
                ByteArray(count)
            }
        }
        assertEquals(CHUNK.toLong(), f.length())
        f.appendBytes(byteArrayOf(9))
        downloadFile(f, size) { offset, count ->
            assertEquals(CHUNK.toLong(), offset)
            assertEquals(3, count)
            "abc".toByteArray()
        }
        assertEquals(size, f.length())
        downloadFile(f, size) { _, _ -> error("already downloaded") }
    }

    @Test fun rejectsShortOrDamagedChunkBeforeWriting() {
        val f = folder.newFile()
        val sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        verifyChunk("abc".toByteArray(), sha)
        assertThrows(IllegalArgumentException::class.java) {
            downloadFile(f, 3) { _, _ -> "bad".toByteArray().also { verifyChunk(it, sha) } }
        }
        assertThrows(IllegalArgumentException::class.java) { downloadFile(f, 3) { _, _ -> byteArrayOf(1) } }
        assertEquals(0L, f.length())
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class DownloadsTest {
    @Test fun privateEpisodeSurvivesRescanAndReopenAndKeepsProgressAfterRemoval() {
        val context = RuntimeEnvironment.getApplication()
        val file = context.filesDir.resolve("offline")
        file.writeText("episode")
        val item = JSONObject().put("id","123").put("series","Show").put("number",3).put("name","release.mkv")
        var library = Library(context)
        library.indexDownload(item, file)
        library.save("pc-123", 18.0, 60.0)
        library.close()
        library = Library(context)
        library.scan()
        assertEquals(Uri.fromFile(file), library.uri("pc-123"))
        assertEquals("Episode 3", library.snapshot().getJSONArray("episodes").getJSONObject(0).getString("title"))
        library.restoreDownloads(emptyList())
        assertEquals(0, library.snapshot().getJSONArray("episodes").length())
        library.restoreDownloads(listOf(item to file))
        assertEquals(18.0, library.resume("pc-123"), 0.01)
        library.unindexDownload("123")
        assertTrue(file.exists())
        assertEquals(0, library.snapshot().getJSONArray("episodes").length())
        library.close()
    }
}
