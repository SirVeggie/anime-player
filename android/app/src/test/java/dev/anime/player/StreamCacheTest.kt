package dev.anime.player

import org.junit.Assert.*
import org.junit.After
import org.junit.Test
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

@org.junit.runner.RunWith(org.robolectric.RobolectricTestRunner::class)
@org.robolectric.annotation.Config(sdk = [35])
class StreamCacheTest {
    private val dir = Files.createTempDirectory("streamcache").toFile()
    private val id = "1-" + "a".repeat(64)
    private fun piece(n: Long) = Piece(id,0,n)
    @After fun clean() { dir.deleteRecursively() }

    @Test fun fifoSurvivesReadsRestartsAndQualityChanges() {
        val cache = StreamCache(dir,6)
        cache.get(piece(0),Cancel()) { byteArrayOf(1,2,3) }
        dir.listFiles()!!.single().setLastModified(1L)
        cache.get(piece(1),Cancel()) { byteArrayOf(4,5,6) }
        val restored = StreamCache(dir,6)
        restored.trim(480)
        assertArrayEquals(byteArrayOf(1,2,3),restored.get(piece(0),Cancel()) { error("miss") })
        restored.get(piece(2),Cancel()) { byteArrayOf(7,8,9) }
        assertFalse(restored.has(piece(0)))
        assertTrue(restored.has(piece(1)))
        assertEquals(6L,restored.bytes())
        restored.resize(3)
        assertTrue(restored.has(piece(2)))
        assertEquals(3L,restored.bytes())
    }

    @Test fun corruptionIsNotPromoted() {
        val cache = StreamCache(dir,20)
        cache.get(piece(0),Cancel()) { byteArrayOf(1,2) }
        dir.listFiles()!!.single().writeBytes(byteArrayOf(3,4))
        assertArrayEquals(byteArrayOf(5,6),cache.get(piece(0),Cancel()) { byteArrayOf(5,6) })
    }

    @Test fun streamAndDownloadShareOneRequest() {
        val cache = StreamCache(dir,100)
        val ready = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val reader = thread {
            cache.get(piece(0),Cancel()) { ready.countDown(); finish.await(2,TimeUnit.SECONDS); byteArrayOf(4) }
        }
        assertTrue(ready.await(2,TimeUnit.SECONDS))
        thread { Thread.sleep(50); finish.countDown() }
        assertArrayEquals(byteArrayOf(4),cache.get(piece(0),Cancel(),false) { error("duplicate") })
        reader.join()
    }

    @Test fun loadedPartsJoinUp() {
        val context = org.robolectric.RuntimeEnvironment.getApplication()
        val store = Streaming(context)
        val item = org.json.JSONObject().put("id",id).put("size",CHUNK * 4L)
        fun media(quality: Int) = StreamMedia(store,PcLink.get(context),item,quality)
        assertEquals(emptyList<Any>(),media(0).loaded(80.0))
        for (n in listOf(3L,1L)) store.cache.get(Piece(id,0,n),Cancel()) { byteArrayOf(1) }
        assertEquals(listOf(.25 to .5,.75 to 1.0),media(0).loaded(80.0))
        store.written[id] = CHUNK.toLong()
        assertEquals("a download fills up from the start",listOf(0.0 to .5,.75 to 1.0),media(0).loaded(80.0))
        for (n in listOf(0L,1L,9L)) store.cache.get(Piece(id,480,n),Cancel()) { byteArrayOf(1) }
        assertEquals(listOf(0.0 to .2,.9 to 1.0),media(480).loaded(80.0).map { Math.round(it.first*1000)/1000.0 to Math.round(it.second*1000)/1000.0 })
        assertEquals(emptyList<Any>(),media(720).loaded(80.0))
        store.downloaded(id) { _, _ -> null }
        assertEquals(listOf(0.0 to 1.0),media(0).loaded(80.0))
    }

    @Test fun preloadingWaitsForTheDownloadOfTheCurrentEpisode() {
        val context = org.robolectric.RuntimeEnvironment.getApplication()
        val store = Streaming(context)
        val media = StreamMedia(store,PcLink.get(context),org.json.JSONObject().put("id",id).put("size",CHUNK * 3L),0)
        store.writing.add(id)
        store.open(id)
        val done = CountDownLatch(1)
        var left = 0L
        val reader = thread { left = media.fill(Cancel(),100); done.countDown() }
        assertFalse(done.await(500,TimeUnit.MILLISECONDS))
        store.downloaded(id) { _, _ -> null }
        store.writing.remove(id)
        assertTrue(done.await(2,TimeUnit.SECONDS))
        assertEquals("room for the next one",100L,left)
        reader.join()
        val cancel = Cancel()
        val other = "2-" + "b".repeat(64)
        store.writing.add(other)
        val stopped = thread { runCatching { StreamMedia(store,PcLink.get(context),org.json.JSONObject().put("id",other).put("size",9L),0).fill(cancel,100) } }
        cancel.cancel()
        stopped.join(2000)
        assertFalse("closing the player ends the wait",stopped.isAlive)
    }
}
