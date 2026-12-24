package dev.anime.player

import org.junit.Assert.*
import org.junit.After
import org.junit.Test
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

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
}
