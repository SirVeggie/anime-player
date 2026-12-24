package dev.anime.player

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class PcStreamTest {
    @Test fun crossBoundarySeekAndShortTail() {
        val size = CHUNK + 3L
        StreamReader(size) { offset, count, _ ->
            ByteArray(count) { (offset + it).toByte() }
        }.use { reader ->
            val out = ByteArray(8)
            assertEquals(5, reader.read(CHUNK - 2L, 8, out))
            assertArrayEquals(byteArrayOf(-2, -1, 0, 1, 2), out.copyOf(5))
            assertEquals(0, reader.read(size, 8, out))
            assertEquals(8, reader.read(63, 8, out))
            assertEquals(63, out.first().toInt())
        }
    }

    @Test fun truncatedChunkFailsInsteadOfReportingEnd() {
        StreamReader(100) { _, _, _ -> ByteArray(12) }.use {
            assertTrue(runCatching { it.read(0, 12, ByteArray(12)) }.isFailure)
        }
    }

    @Test fun closeInterruptsPendingRead() {
        val started = CountDownLatch(1)
        val reader = StreamReader(100) { _, _, cancel ->
            started.countDown()
            while (!cancel.cancelled) Thread.sleep(10)
            error("Cancelled")
        }
        val finished = CountDownLatch(1)
        thread {
            if (runCatching { reader.read(0, 1, ByteArray(1)) }.isFailure) finished.countDown()
        }
        assertTrue(started.await(2, TimeUnit.SECONDS))
        reader.close()
        assertTrue(finished.await(2, TimeUnit.SECONDS))
    }
}
