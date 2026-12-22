package dev.anime.player

import android.content.pm.PackageInfo
import android.content.pm.Signature
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.IOException

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class UpdaterTest {
    @get:Rule val folder = TemporaryFolder()
    private val build = Update(3, "0.1.2", 3, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")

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
        assertThrows(Exception::class.java) { Update.parse("""{"version":"1"}""") }
    }

    @Suppress("DEPRECATION")
    private fun app(name: String, code: Int, version: String, vararg keys: String) = PackageInfo().apply {
        packageName = name
        versionCode = code
        versionName = version
        signatures = keys.map { Signature(it) }.toTypedArray()
    }

    @Test fun onlyANewerBuildWithTheSameSignerReplacesTheApp() {
        val installed = app("dev.anime.player", 2, "0.1.1", "aa")
        assertTrue(build.replaces(installed, app("dev.anime.player", 3, "0.1.2", "aa")))
        assertFalse(build.replaces(installed, app("dev.other", 3, "0.1.2", "aa")))
        assertFalse(build.replaces(installed, app("dev.anime.player", 4, "0.1.2", "aa")))
        assertFalse(build.replaces(installed, app("dev.anime.player", 3, "0.1.3", "aa")))
        assertFalse(build.replaces(installed, app("dev.anime.player", 3, "0.1.2", "bb")))
        assertFalse(build.replaces(installed, app("dev.anime.player", 3, "0.1.2", "aa", "bb")))
        assertFalse(build.replaces(installed, app("dev.anime.player", 3, "0.1.2")))
        assertFalse(build.replaces(app("dev.anime.player", 3, "0.1.2", "aa"), app("dev.anime.player", 3, "0.1.2", "aa")))
        assertFalse(build.replaces(app("dev.anime.player", 2, "0.1.1"), app("dev.anime.player", 3, "0.1.2")))
    }

    @Test fun checksOnceADay() {
        val day = 24 * 60 * 60 * 1000L
        assertTrue(checkDue(day * 100, 0))
        assertFalse(checkDue(day * 100, day * 100 - 1))
        assertFalse(checkDue(day * 100, day * 99 + 1))
        assertTrue(checkDue(day * 100, day * 99))
        assertTrue(checkDue(day * 100, day * 200))
    }

    @Test fun refusesRedirectsUnknownCertificatesAndLongFiles() {
        val cert = TestCert("localhost")
        val stranger = TestPc(cert) { Answer(200, "secret".toByteArray()) }
        val server = TestPc(cert) { seen ->
            if (" /moved " in seen.line) Answer(302, headers = mapOf("Location" to "https://localhost:${stranger.port}/file"))
            else Answer(200, "content".toByteArray())
        }
        val url = "https://localhost:${server.port}"
        fun get(path: String, limit: Int = 100) = ByteArrayOutputStream()
            .also { out -> fetchPublic(url + path, limit, out) { it.sslSocketFactory = cert.client; it.setHostnameVerifier { _, _ -> true } } }.toString()
        assertEquals("content", get("/file"))
        assertThrows(IOException::class.java) { get("/moved") }
        assertThrows(IOException::class.java) { get("/file", 3) }
        assertEquals(0, stranger.connections.get())
        val before = server.seen.size
        assertThrows(IOException::class.java) { fetchPublic("$url/file", 100, ByteArrayOutputStream()) }
        assertEquals(before, server.seen.size)
        server.close()
        stranger.close()
    }
}
