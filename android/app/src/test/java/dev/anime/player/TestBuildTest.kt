package dev.anime.player

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TestBuildTest {
    @get:Rule val folder = TemporaryFolder()
    private val build = TestBuild(3, "0.1.2", 3, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")

    @Test fun requiresExactLengthAndDigest() {
        val file = folder.newFile()
        file.writeText("abc")
        assertTrue(build.matches(file))
        file.writeText("abd")
        assertFalse(build.matches(file))
        file.writeText("ab")
        assertFalse(build.matches(file))
    }

    @Test fun rejectsInvalidMetadata() {
        assertThrows(IllegalArgumentException::class.java) { build.copy(size = Int.MAX_VALUE) }
        assertThrows(IllegalArgumentException::class.java) { build.copy(sha = "invalid") }
        assertThrows(IllegalArgumentException::class.java) { build.copy(version = "unexpected text") }
    }
}
