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

    @Test fun queueExtendsWithoutDuplicatesOrRenumbering() {
        val queue = DownloadQueue()
        queue.add(listOf("a","b"))
        queue.finish("a")
        queue.add(listOf("b","c","c"))
        assertEquals(1 to listOf("b","c"),queue.snapshot())
        queue.clear()
        queue.add(listOf("new"))
        assertEquals(0 to listOf("new"), queue.snapshot())
    }

    @Test fun retriesTransientFailuresAndHonorsPause() {
        val delays = mutableListOf<Long>()
        var attempts = 0
        val result = retryTransfer({false}, {delays.add(it)}, {}) {
            if (++attempts < 4) throw IOException("offline")
            "ok"
        }
        assertEquals("ok",result)
        assertEquals(listOf(500L,1000L,2000L), delays)
        assertThrows(IOException::class.java) {
            retryTransfer({true}, notify = {}) { error("must not fetch") }
        }
        assertThrows(IllegalStateException::class.java) {
            retryTransfer({false}, notify = {fail()}) { error("changed") }
        }
    }

    @Test fun budgetIncludesExistingCopiesAndReserveUsesRemainingBytes() {
        checkSpace(200, 80, 20, 100, 180)
        checkSpace(200, 80, 200, 0, 0)
        assertThrows(IllegalStateException::class.java) { checkSpace(200,80,21,100,0) }
        assertThrows(IllegalStateException::class.java) { checkSpace(200,80,21,0,180) }
    }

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
    @Test fun seriesTakeTurnsAndTheWatchedOneGoesFirst() {
        val catalog = listOf("a1","a2","a3","b1","b2","c1","d1").associateWith {
            JSONObject().put("series", it.take(1)).put("number", it.drop(1).toInt())
        }
        val queue = DownloadQueue()
        val queued = catalog.keys.toList() - "d1"
        queue.add(queued)
        fun plan(smart: Boolean = true, watching: Watching? = null) = queue.plan(catalog, smart, listOf("b"), watching)
        assertEquals("last watched starts", listOf("b1","a1","c1","b2","a2","a3"), plan())
        assertEquals("as queued", queued, plan(smart = false))
        assertEquals("from the episode on", listOf("a2","a3","a1","b1","b2","c1"), plan(smart = false, watching = Watching("a", "a2")))
        assertEquals("not queued itself", listOf("a1","a2","a3","b1","c1","b2"), plan(watching = Watching("a", null)))
        queue.finish("b1", "b")
        assertEquals(listOf("a1","c1","b2","a2","a3"), plan())
        queue.finish("a1", "a")
        queue.add(listOf("d1"))
        assertEquals("a new series gets the next turn", listOf("c1","d1","b2","a2","a3"), plan())
        assertEquals("without the PC's list", 5, queue.plan(emptyMap(), true, emptyList(), null).size)
    }

    @Test fun markersFollowTheExactDownloadAndPersistOffline() {
        val context = RuntimeEnvironment.getApplication()
        val item = JSONObject("""{"id":"101","series":"Show","number":1,"name":"release.mkv"}""")
        val file = context.filesDir.resolve("offline")
        val library = Library(context)
        library.indexDownload(item, file)
        val data = JSONObject("""{"series":[],"categories":[],"files":[
          {"id":"101","series":"Show","name":"release.mkv","segments":[{"kind":"op","start":5,"end":95}]},
          {"id":"202","series":"Other","name":"release.mkv"}]}""")
        library.updateCategories(data)
        library.setAutoSkip(true)
        assertTrue(library.snapshot().getBoolean("dimAway"))
        library.setDimAway(false)
        library.close()
        val reopened = Library(context)
        reopened.restoreDownloads(listOf(item to file))
        fun row() = reopened.snapshot().getJSONArray("episodes").getJSONObject(0)
        assertEquals("101", row().getString("pcId"))
        assertTrue(reopened.snapshot().getBoolean("autoSkip"))
        assertFalse(reopened.snapshot().getBoolean("dimAway"))
        assertEquals(95,row().getJSONArray("segments").getJSONObject(0).getInt("end"))
        data.getJSONArray("files").getJSONObject(0).remove("segments")
        reopened.updateCategories(data)
        assertEquals(0,row().getJSONArray("segments").length())
        reopened.close()
    }

    @Test fun offsetAndResumeThreshold() {
        val context = RuntimeEnvironment.getApplication()
        val library = Library(context)
        val item = JSONObject().put("id","49").put("series","Show").put("number",49).put("name","release.mkv")
        library.indexDownload(item, context.filesDir.resolve("offline"))
        library.updateCategories(JSONObject("""{"series":[{"series":"Show","offset":48}],"files":[],"categories":[]}"""))
        library.save("pc-49", 59.9, 1440.0)
        val row = library.snapshot().getJSONArray("episodes").getJSONObject(0)
        assertEquals("Episode 1",row.getString("title"))
        assertEquals(0L,row.getLong("updated"))
        assertEquals(0.0,library.resume("pc-49"),0.0)
        library.save("pc-49",60.0,1440.0)
        assertEquals(60.0,library.resume("pc-49"),0.0)
        assertEquals(35.0,persistedPosition(35.0,35.0),0.0)
        library.close()
    }

    @Test fun privateEpisodeSurvivesRescanAndReopenAndKeepsProgressAfterRemoval() {
        val context = RuntimeEnvironment.getApplication()
        val file = context.filesDir.resolve("offline")
        file.writeText("episode")
        val item = JSONObject().put("id","123").put("series","Show").put("number",3).put("name","release.mkv")
        var library = Library(context)
        library.indexDownload(item, file)
        library.save("pc-123", 81.0, 600.0)
        library.close()
        library = Library(context)
        library.scan()
        assertEquals(Uri.fromFile(file), library.uri("pc-123"))
        assertEquals("Episode 3", library.snapshot().getJSONArray("episodes").getJSONObject(0).getString("title"))
        library.restoreDownloads(emptyList())
        assertEquals(0, library.snapshot().getJSONArray("episodes").length())
        library.restoreDownloads(listOf(item to file))
        assertEquals(81.0, library.resume("pc-123"), 0.01)
        library.unindexDownload("123")
        assertTrue(file.exists())
        assertEquals(0, library.snapshot().getJSONArray("episodes").length())
        library.close()
    }
}
