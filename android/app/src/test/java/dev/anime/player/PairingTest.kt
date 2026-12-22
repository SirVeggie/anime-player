package dev.anime.player

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.nio.file.Files
import java.util.Base64
import javax.crypto.spec.SecretKeySpec

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class PairingTest {
    private val site = "https://example.org"
    private val code = "c0de".repeat(8)
    private fun payload() = JSONObject().put("v", 1).put("name", "My PC").put("cert", "ab".repeat(32))
        .put("addresses", JSONArray(listOf("192.168.1.5:47630"))).put("code", code)
        .put("relay", JSONObject().put("url", "https://example.org").put("host", "cd".repeat(16)))
    private fun encode(text: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(text)
    private fun link(json: JSONObject) = "kinokoi://pair#" + encode(json.toString().toByteArray())
    private fun rejects(text: String): BadLink {
        val error = assertThrows(text.take(80), BadLink::class.java) { PairingLink.parse(text, site) }
        assertFalse(code in error.toString())
        assertNull(error.cause)
        return error
    }

    @Test fun acceptsBothForms() {
        val body = encode(payload().toString().toByteArray())
        for (prefix in listOf("$site/pair#", "kinokoi://pair#", "  kinokoi://pair#")) {
            val offer = PairingLink.parse("$prefix$body\n", site)
            assertEquals("My PC", offer.peer.name)
            assertEquals(listOf("192.168.1.5:47630"), offer.peer.addresses)
            assertEquals(Relay("example.org", 443, "cd".repeat(16)), offer.peer.relay)
            assertEquals(code, offer.code)
        }
        assertNull(PairingLink.parse(link(payload().apply { remove("relay") }), site).peer.relay)
        assertEquals("[fd00::5]:80", PairingLink.parse(link(payload().put("addresses", JSONArray(listOf("[fd00::5]:80")))), site).peer.addresses[0])
    }

    @Test fun rejectsOtherLinks() {
        val body = encode(payload().toString().toByteArray())
        for (text in listOf("", "hello", body, "https://evil.example/pair#$body", "http://example.org/pair#$body", "$site/pair?$body",
            "$site.evil.example/pair#$body", "kinokoi://other#$body", "kinokoi://pair#", "kinokoi://pair#$body=", "kinokoi://pair#$body&x=1",
            "kinokoi://pair#" + "A".repeat(5000))) rejects(text)
    }

    @Test fun rejectsMalformedPayloads() {
        val good = payload().toString()
        for (raw in listOf("", "[]", "null", "\"text\"", "{", good.dropLast(1), "$good{}", good + "x"))
            rejects("kinokoi://pair#" + encode(raw.toByteArray()))
        rejects("kinokoi://pair#" + encode(good.toByteArray() + byteArrayOf(0xff.toByte())))
        fun bad(key: String, value: Any?) = rejects(link(payload().put(key, value)))
        for (key in listOf("v", "name", "cert", "addresses", "code")) rejects(link(payload().apply { remove(key) }))
        for (value in listOf(0, "1", 1.5, -1, true)) bad("v", value)
        assertTrue("newer" in bad("v", 2).message!!)
        for (value in listOf(5, "", "  ", "\u202e\u0000")) bad("name", value)
        for (value in listOf("AB".repeat(32), "ab".repeat(31), "ab".repeat(33), "zz".repeat(32), "ab".repeat(32) + "\n")) bad("cert", value)
        for (value in listOf("C0DE".repeat(8), "c0de", 5)) bad("code", value)
        for (value in listOf("192.168.1.5", "192.168.1.5:0", "192.168.1.5:70000", "192.168.1.500:80", "pc.local:80", "127.0.0.1:80", "0.0.0.0:80",
            "224.0.0.1:80", "255.255.255.255:80", "[::1]:80", "[::ffff:127.0.0.1]:80", "[fe80::1%wlan0]:80", "[dead]:80", "1.2.3.4:80/x", "a@1.2.3.4:80"))
            bad("addresses", JSONArray(listOf("192.168.1.5:47630", value)))
        bad("addresses", JSONArray((1..17).map { "192.168.1.$it:80" }))
        bad("addresses", JSONArray(listOf(5)))
        bad("addresses", "192.168.1.5:47630")
        rejects(link(payload().put("addresses", JSONArray()).apply { remove("relay") }))
        for (url in listOf("http://example.org", "https://", "https://user@example.org", "https://example.org/path", "https://example.org?x", "https://example.org#x",
            "https://example.org:0", "https://exa mple.org", "https://example.org\r\nX: y", "ftp://example.org"))
            bad("relay", JSONObject().put("url", url).put("host", "cd".repeat(16)))
        bad("relay", JSONObject().put("url", "https://example.org").put("host", "../../control"))
        bad("relay", "https://example.org")
    }

    @Test fun namesCannotBreakTheQuestion() {
        assertEquals("evilPC", PairingLink.cleanName("evil\u202e\n\u0000\u2066PC"))
        assertEquals(64, PairingLink.cleanName("🐟".repeat(500)).codePointCount(0, 128))
        assertEquals("Älä 日本 🐟", PairingLink.cleanName(" Älä 日本 🐟 "))
    }

    @Test fun tokenIsEncryptedAndBoundToTheCertificate() {
        val dir = Files.createTempDirectory("store").toFile()
        val vault = TokenVault { SecretKeySpec(ByteArray(32) { it.toByte() }, "AES") }
        val store = PairingStore(dir, vault)
        val token = "5ec7e7".repeat(10) + "abcd"
        val pairing = Pairing(PairingLink.parse(link(payload()), site).peer, token, manage = true)
        assertNull(store.load())
        store.save(pairing)
        assertEquals(pairing, store.load())
        val file = dir.listFiles()!!.single()
        assertFalse(token in file.readText())
        assertFalse(token in pairing.toString())
        val other = JSONObject(file.readText()).put("cert", "cd".repeat(32))
        file.writeText(other.toString())
        assertNull(store.load()!!.token)
        assertFalse(store.load()!!.removed)
        // A lost key keeps the PC's name, so the app can say what to pair with.
        store.save(pairing)
        val lost = PairingStore(dir, TokenVault { SecretKeySpec(ByteArray(32), "AES") }).load()!!
        assertNull(lost.token)
        assertEquals("My PC", lost.peer.name)
        store.save(pairing.copy(token = null))
        assertTrue(store.load()!!.removed)
        file.writeText("{broken")
        assertNull(store.load())
        store.clear()
        assertNull(store.load())
        dir.deleteRecursively()
    }
}
