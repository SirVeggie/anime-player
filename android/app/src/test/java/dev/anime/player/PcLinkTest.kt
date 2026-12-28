package dev.anime.player

import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.ConscryptMode
import java.io.DataInputStream
import java.io.File
import java.io.IOException
import java.net.ServerSocket
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.thread

private const val TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
private const val HOST = "0123456789abcdef0123456789abcdef"

/** Runs with Conscrypt, the TLS library Android uses. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
@ConscryptMode(ConscryptMode.Mode.ON)
open class PcLinkTest {
    private val cert = TestCert("pc", expired = true)
    private val site = TestCert("localhost")
    private val dir = Files.createTempDirectory("link").toFile()
    private val store = PairingStore(dir, TokenVault { SecretKeySpec(ByteArray(32), "AES") })
    private val servers = mutableListOf<TestServer>()
    private var hello = JSONObject().put("name", "My PC").put("addresses", JSONArray()).put("manage", false)
    private val content = ByteArray(CHUNK + 1234) { (it * 31 + it / 7).toByte() }
    private val file = "7-" + "ab".repeat(32)
    @Volatile private var known = true

    @After fun stop() {
        servers.forEach { it.close() }
        dir.deleteRecursively()
    }

    private fun serve(seen: Seen): Answer {
        val (method, path) = seen.line.split(' ')
        if (path == "/pc/pair") return if (method == "POST" && JSONObject(String(seen.body)).getString("code") == "c0de".repeat(8))
            Answer(200, JSONObject().put("device", "d1").put("token", TOKEN).put("name", "My PC").toString().toByteArray()) else Answer(403)
        if (!known || seen.headers["authorization"] != "Bearer $TOKEN") return Answer(401)
        if (path == "/pc/hello") return Answer(200, hello.toString().toByteArray(), chunked = true)
        if (path == "/pc/browse") return Answer(200, """{"files":[{"id":"$file","series":"Show","number":1,"name":"one.mkv","size":${content.size}}],
            "series":[],"categories":[]}""".toByteArray())
        if (path.startsWith("/pc/episode/$file/")) {
            val offset = path.substringAfterLast('/').toInt()
            val part = content.copyOfRange(offset, minOf(content.size, offset + CHUNK))
            return Answer(200, part, mapOf("X-Chunk-SHA256" to sha256(part)))
        }
        return Answer(404)
    }

    private fun pc(with: TestCert = cert, port: Int = 0, answer: (Seen) -> Answer = ::serve) = TestPc(with, port, answer).also { servers += it }
    private fun relay(target: (() -> Int)?) = TestRelay(site, target).also { servers += it }
    private fun relayOf(server: TestRelay) = Relay("localhost", server.port, HOST)
    private fun peer(vararg addresses: String, relay: TestRelay? = null) = Peer("My PC", cert.sha, addresses.toList(), relay?.let(::relayOf))
    private fun link(peer: Peer? = null) = PcLink(store.also { if (peer != null) it.save(Pairing(peer, TOKEN)) }, site.client)
    private fun freePort() = ServerSocket(0).use { it.localPort }
    private fun PcLink.get(path: String, limit: Int = 1 shl 24, cancel: Cancel = Cancel()) = request(Request(path, limit, timeout = 5000), cancel)
    private fun PcLink.route() = state().optString("route")

    @Test fun streamingSeeksOverPairedConnectionAndRejectsBadChunks() {
        val pc = pc()
        val link = link(peer(pc.address))
        val out = ByteArray(16)
        fun media(connection: PcLink) = StreamMedia(Streaming(RuntimeEnvironment.getApplication()), connection,
            JSONObject().put("id",file).put("size",content.size), 0)
        openStream(media(link)).use {
            assertEquals(16, it.read(CHUNK + 4L, 16, out))
            assertArrayEquals(content.copyOfRange(CHUNK + 4, CHUNK + 20), out)
            assertEquals(16, it.read(100, 16, out))
            assertArrayEquals(content.copyOfRange(100, 116), out)
        }
        val bad = pc { Answer(200, ByteArray(1234)) }
        Streaming(RuntimeEnvironment.getApplication()).cache.promoted(file)
        val invalid = media(link(peer(bad.address)))
        openStream(invalid).use {
            assertTrue(runCatching { it.read(CHUNK.toLong(), 16, out) }.isFailure)
        }
    }

    @Test fun reducedStreamPreloadsNextAndServesOffline() {
        val other = "8-" + "bc".repeat(32)
        val server = pc { seen ->
            val route = seen.line.split(' ')[1]
            val bytes = if (route.endsWith("/duration")) """{"seconds":10}""".toByteArray() else route.toByteArray()
            Answer(200, bytes, mapOf("X-Chunk-SHA256" to sha256(bytes)))
        }
        val link = link(peer(server.address))
        val store = Streaming(RuntimeEnvironment.getApplication())
        store.configure(JSONObject("""{"quality":480,"limit":1,"preload":true}"""))
        fun media(id: String) = StreamMedia(store,link,JSONObject().put("id",id).put("size",1000),480)
        val first = media(file)
        val second = media(other)
        ReadAhead(store).use { ahead ->
            ahead.begin(first,second)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (store.cache.complete().size < 2 && System.nanoTime() < deadline) Thread.sleep(25)
            assertEquals(2,store.cache.complete().size)
        }
        val requests = server.seen.size
        LocalPlaylist(second).use { source ->
            val manifest = java.net.URL(source.url).readText()
            assertTrue(manifest.contains("#EXTINF:2.0,"))
            assertEquals("/pc/stream/$other/480/1",java.net.URL(java.net.URL(source.url),"1.ts").readText())
        }
        assertEquals(requests,server.seen.size)
        store.configure(JSONObject("""{"quality":720,"limit":1,"preload":true}"""))
        assertEquals(0L,store.cache.bytes())
    }

    @Test fun usesThisNetworkFirstAndKeepsTheConnection() {
        val pc = pc()
        val relay = relay { pc.port }
        val link = link(peer("127.0.0.1:${freePort()}", pc.address, relay = relay))
        repeat(3) { assertEquals(200, link.get("/pc/browse").code) }
        assertEquals("lan", link.route())
        assertEquals(1, pc.connections.get())
        assertEquals(0, relay.connections.get())
    }

    @Test fun fallsBackToTheRelayWithinTheLimit() {
        val pc = pc()
        val relay = relay { pc.port }
        // Accepts connections but never answers, like a device that dropped off the network.
        val silent = ServerSocket(0)
        val link = link(peer("127.0.0.1:${silent.localPort}", relay = relay))
        val start = System.nanoTime()
        assertEquals(200, link.get("/pc/browse").code)
        assertTrue((System.nanoTime() - start) / 1e9 < 5)
        assertEquals("relay", link.route())
        val head = relay.heads.single()
        assertEquals("GET /link/v1/connect/$HOST HTTP/1.1", head.line)
        assertEquals("kinokoi-link", head.headers["upgrade"])
        assertNull(head.headers["authorization"])
        // The relay only ever carries the inner TLS session.
        assertFalse(TOKEN in relay.carried.toString("ISO-8859-1"))
        assertFalse("/pc/" in relay.carried.toString("ISO-8859-1"))
        // It keeps using what worked.
        assertEquals(200, link.get("/pc/browse").code)
        assertEquals(1, relay.connections.get())
        silent.close()
    }

    @Test fun neverSendsTheTokenToAnotherCertificate() {
        val stranger = pc(TestCert("pc"))
        val link = link(peer(stranger.address))
        val error = assertThrows(Unreachable::class.java) { link.get("/pc/browse") }
        assertTrue(error.message!!.startsWith("Another device answered"))
        assertEquals(0, stranger.seen.size)
        assertEquals("paired", link.state().getString("state"))

        val good = pc()
        val honest = link(peer(stranger.address, good.address))
        assertEquals(200, honest.get("/pc/browse").code)
        assertEquals(0, stranger.seen.size)

        val relay = relay { stranger.port }
        assertThrows(Unreachable::class.java) { link(peer(relay = relay)).get("/pc/browse") }
        assertEquals(1, relay.heads.size)
        assertEquals(0, stranger.seen.size)
    }

    @Test fun relayNeedsAValidCertificateForItsName() {
        val pc = pc()
        val relay = relay { pc.port }
        store.save(Pairing(peer(relay = relay), TOKEN))
        for (factory in listOf(TestCert("localhost").client, javax.net.ssl.SSLSocketFactory.getDefault() as javax.net.ssl.SSLSocketFactory))
            assertThrows(Unreachable::class.java) { PcLink(store, factory).get("/pc/browse") }
        val other = TestCert("elsewhere")
        val misnamed = TestRelay(other) { pc.port }.also { servers += it }
        store.save(Pairing(peer(relay = misnamed), TOKEN))
        assertThrows(Unreachable::class.java) { PcLink(store, other.client).get("/pc/browse") }
        assertEquals(0, relay.heads.size + misnamed.heads.size + pc.seen.size)
    }

    @Test fun saysWhenThePcIsOfflineOrTheRelayIsBusy() {
        val relay = relay(null)
        val link = link(peer(relay = relay))
        assertTrue("off or not online" in assertThrows(Unreachable::class.java) { link.get("/pc/browse") }.message!!)
        // Artwork doesn't knock again right away. A request by the user does.
        assertThrows(Unreachable::class.java) { link.request(Request("/pc/browse", 100), eager = false) }
        assertEquals(1, relay.connections.get())
        relay.status = 429
        assertTrue("busy" in assertThrows(Unreachable::class.java) { link.get("/pc/browse") }.message!!)
        assertEquals("", link.route())
        val pc = pc()
        relay.target = { pc.port }
        assertEquals(200, link.get("/pc/browse").code)
        assertEquals("relay", link.route())
    }

    @Test fun keepsBytesThatArriveWithTheUpgrade() {
        val echo = ServerSocket(0)
        thread(isDaemon = true) { echo.accept().use { it.getInputStream().copyTo(it.getOutputStream()) } }
        val relay = relay { echo.localPort }
        relay.greeting = "early bytes ".toByteArray()
        val socket = openRelay(relayOf(relay), site.client, Cancel())
        socket.soTimeout = 5000
        socket.getOutputStream().write("and later".toByteArray())
        val all = ByteArray(21)
        DataInputStream(socket.getInputStream()).readFully(all)
        assertEquals("early bytes and later", String(all))
        // The far side closing reaches this side.
        relay.drop()
        assertEquals(-1, runCatching { socket.getInputStream().read() }.getOrDefault(-1))
        socket.close()
        echo.close()
    }

    @Test fun removedDeviceStopsAskingAndHasToPairAgain() {
        val pc = pc()
        val link = link(peer(pc.address))
        assertEquals(200, link.get("/pc/browse").code)
        known = false
        val error = assertThrows(IllegalStateException::class.java) { link.get("/pc/browse") }
        assertEquals("My PC removed this device. Pair it again.", error.message)
        assertEquals("removed", link.state().getString("state"))
        val asked = pc.seen.size
        assertThrows(IllegalStateException::class.java) { link.get("/pc/browse") }
        assertEquals(asked, pc.seen.size)
        // Still known after a restart, without the token.
        assertEquals("removed", link().state().getString("state"))
        assertNull(store.load()!!.token)
    }

    @Test fun cancelStopsAWaitingRequestOnBothRoutes() {
        val stuck = CountDownLatch(1)
        val pc = pc { stuck.await(20, TimeUnit.SECONDS); Answer(200) }
        val relay = relay { pc.port }
        for (peer in listOf(peer(pc.address), peer(relay = relay))) {
            val link = link(peer)
            val cancel = Cancel()
            val result = LinkedBlockingQueue<Throwable>()
            val before = pc.seen.size
            thread { result.put(runCatching { link.request(Request("/pc/browse", 100), cancel) }.exceptionOrNull() ?: AssertionError("finished")) }
            for (i in 0 until 500) { if (pc.seen.size > before) break; Thread.sleep(10) }
            assertTrue(pc.seen.size > before)
            cancel.cancel()
            assertTrue(result.poll(2, TimeUnit.SECONDS) is IOException)
        }
        stuck.countDown()
    }

    @Test fun reconnectsWhenThePcClosedAnIdleConnection() {
        val pc = pc()
        val link = link(peer(pc.address))
        link.get("/pc/browse")
        pc.drop()
        assertEquals(200, link.get("/pc/browse").code)
        assertEquals(2, pc.connections.get())
    }

    @Test fun timesOutOnASilentPc() {
        val pc = pc { Thread.sleep(3000); Answer(200) }
        val link = link(peer(pc.address))
        assertThrows(java.net.SocketTimeoutException::class.java) { link.request(Request("/pc/browse", 100, timeout = 300)) }
        // A change must never be sent twice.
        assertThrows(IOException::class.java) { link.request(Request("/pc/browse", 100, post = true, timeout = 300)) }
        assertEquals(1, pc.seen.count { it.line.startsWith("POST") })
    }

    @Test fun helloRefreshesNameAndAddresses() {
        val pc = pc()
        val link = link(peer(pc.address))
        hello = JSONObject().put("name", "New name").put("manage", true)
            .put("addresses", JSONArray(listOf("10.0.0.9:47630", "127.0.0.1:80", "nonsense", "10.0.0.9:47630")))
        link.hello()
        assertEquals("New name", link.state().getString("name"))
        assertTrue(link.state().getBoolean("manage"))
        val saved = store.load()!!
        assertEquals(listOf("10.0.0.9:47630"), saved.peer.addresses)
        assertEquals(TOKEN, saved.token)
        assertEquals(cert.sha, saved.peer.cert)
        hello.put("addresses", JSONArray())
        link.hello()
        assertEquals(listOf("10.0.0.9:47630"), store.load()!!.peer.addresses)
        hello = JSONObject().put("name", 5)
        assertThrows(IOException::class.java) { link.hello() }
    }

    @Test fun learnsTheRelayAfterPairing() {
        val pc = pc()
        val relay = relay { pc.port }
        val link = link(peer(pc.address))
        link.hello()
        assertNull(store.load()!!.peer.relay)
        hello.put("relay", JSONObject().put("url", relayOf(relay).url).put("host", HOST))
        link.hello()
        assertEquals(relayOf(relay), store.load()!!.peer.relay)
        assertEquals("lan", link.state().getString("route"))
        // Away from home the saved address leads nowhere.
        hello.put("addresses", JSONArray(listOf("10.0.0.9:47630")))
        link.hello()
        link.restart()
        link.hello()
        assertEquals("relay", link.state().getString("route"))
        hello.remove("relay")
        link.hello()
        assertEquals(relayOf(relay), store.load()!!.peer.relay)
        hello.put("relay", JSONObject.NULL)
        link.hello()
        assertNull(store.load()!!.peer.relay)
    }

    private fun payload(relay: TestRelay, code: String) = "kinokoi://pair#" + Base64.getUrlEncoder().withoutPadding().encodeToString(
        JSONObject().put("v", 1).put("name", "My PC").put("cert", cert.sha).put("addresses", JSONArray()).put("code", code)
            .put("relay", JSONObject().put("url", "https://localhost:${relay.port}").put("host", HOST)).toString().toByteArray())

    @Test fun pairsOnlyAfterTheUserAgreesAndReplacesTheOldPc() {
        val pc = pc()
        val relay = relay { pc.port }
        store.save(Pairing(Peer("Old PC", "cd".repeat(32), listOf("10.0.0.1:1"), null), "f".repeat(64)))
        val link = PcLink(store, site.client)
        link.offer(payload(relay, "c0de".repeat(8)))
        val offer = link.state().getJSONObject("offer")
        assertEquals("My PC", offer.getString("name"))
        assertEquals("Old PC", offer.getString("replaces"))
        for (secret in listOf("c0de", cert.sha, HOST, "localhost", TOKEN)) assertFalse(secret in link.state().toString())
        assertEquals(0, relay.connections.get())
        // An answer to an earlier question must not accept this one.
        assertNull(link.pair(offer.getInt("id") - 1, "Tablet"))
        assertEquals(0, relay.connections.get())
        assertEquals(true, link.pair(offer.getInt("id"), "Tablet"))
        assertEquals("Tablet", JSONObject(String(pc.seen.single().body)).getString("name"))
        assertNull(pc.seen.single().headers["authorization"])
        assertEquals("paired", link.state().getString("state"))
        assertEquals("relay", link.route())
        assertFalse(link.state().has("offer"))
        assertEquals(200, link.get("/pc/browse").code)
        assertEquals(TOKEN, store.load()!!.token)
        link.unpair()
        assertEquals("none", link.state().getString("state"))
        assertNull(store.load())
        assertThrows(IllegalStateException::class.java) { link.get("/pc/browse") }
    }

    @Test fun aFailedPairingKeepsTheOldPc() {
        val pc = pc()
        val relay = relay { pc.port }
        val link = link(peer("10.0.0.1:1"))
        link.offer(payload(relay, "dead".repeat(8)))
        val id = link.state().getJSONObject("offer").getInt("id")
        assertNull(link.pair(id, "Tablet"))
        val offer = link.state().getJSONObject("offer")
        assertTrue(offer.getBoolean("expired"))
        assertTrue("expired" in offer.getString("error"))
        assertNull(link.pair(id, "Tablet"))
        assertEquals(1, pc.seen.size)
        link.dismiss(id)
        assertFalse(link.state().has("offer"))
        assertEquals("paired", link.state().getString("state"))
        relay.target = null
        link.offer(payload(relay, "c0de".repeat(8)))
        val next = link.state().getJSONObject("offer").getInt("id")
        assertNull(link.pair(next, "Tablet"))
        assertFalse(link.state().getJSONObject("offer").getBoolean("expired"))
        relay.target = { pc.port }
        assertEquals(false, link.pair(next, "Tablet"))
        assertEquals(2, pc.seen.size)
    }

    @Test fun scoresAreAskedThroughThePc() {
        var answer = Answer(200, """{"state":"ready","score":85}""".toByteArray())
        val pc = pc { answer }
        val link = link(peer(pc.address))
        val look = score(file, null, link::request)
        assertEquals("ready", look.getString("state"))
        assertEquals(85.0, look.getDouble("score"), 0.0)
        assertFalse(look.getBoolean("saving"))
        assertTrue(score(file, 90.5, link::request).getBoolean("saving"))
        assertEquals(listOf("GET /pc/score/$file HTTP/1.1", "POST /pc/score/$file HTTP/1.1"), pc.seen.map { it.line })
        assertEquals("score", pc.seen[1].headers["x-anime-action"])
        assertEquals(90.5, JSONObject(String(pc.seen[1].body)).getDouble("score"), 0.0)

        fun message() = score(file, 90.0, link::request).also { assertEquals("failed", it.getString("state")) }.getString("message")
        answer = Answer(404)
        assertTrue(message().contains("too old"))
        answer = Answer(409)
        assertTrue(message().contains("changed on the PC"))
        pc.close()
        assertTrue(message().contains("reach your PC"))
        answer = Answer(401)
        val other = pc { Answer(401) }
        val removed = score(file, null, link(peer(other.address))::request)
        assertEquals("My PC removed this device. Pair it again.", removed.getString("message"))
    }

    @Test fun downloadResumesWhenTheRouteChanges() {
        val port = freePort()
        val home = pc(port = port) { seen ->
            // The phone leaves home during the second chunk.
            if (seen.line.contains("/$CHUNK ")) { servers.first().close(); Answer(500) } else serve(seen)
        }
        val away = pc()
        val relay = relay { away.port }
        val link = link(peer(home.address, relay = relay))
        val events = LinkedBlockingQueue<JSONObject>()
        val context = RuntimeEnvironment.getApplication()
        val indexed = LinkedBlockingQueue<File>()
        val downloads = Downloads(context, link, events::put, {}, {}, { _, f -> f?.let(indexed::put) }, { error("no library") }, { _, _ -> null }, { _, _, _ -> })
        context.getSharedPreferences("download-limits", 0).edit().putLong("reserve", 0).commit()
        context.filesDir.resolve("episodes").mkdirs()
        downloads.handle(JSONObject().put("action", "pc"))
        downloads.handle(JSONObject().put("action", "download").put("ids", JSONArray(listOf(file))))
        val done = indexed.poll(30, TimeUnit.SECONDS)
        assertNotNull("$events", done)
        assertArrayEquals(content, done!!.readBytes())
        assertEquals("relay", link.route())
        assertEquals(listOf("GET /pc/episode/$file/$CHUNK HTTP/1.1"), away.seen.map { it.line })
        // And back home again, as after a network change.
        val back = pc(port = port)
        link.restart()
        assertEquals(200, link.get("/pc/browse").code)
        assertEquals("lan", link.route())
        assertEquals(1, back.seen.size)
        downloads.close()
    }
}

/** The same with the JDK's own TLS. */
@ConscryptMode(ConscryptMode.Mode.OFF)
class PcLinkPlatformTlsTest : PcLinkTest()

class HttpTest {
    private fun head(text: String) = readHead(text.replace("\n", "\r\n").byteInputStream())

    @Test fun rejectsHostileHeads() {
        assertEquals("5", head("HTTP/1.1 200 OK\nContent-Length: 5\n\n")["content-length"])
        assertFalse(head("HTTP/1.1 200\nConnection: close\n\n").reusable)
        assertFalse(head("HTTP/1.0 200 OK\n\n").reusable)
        for (text in listOf("", "HTTP/1.1 200 OK\n", "HTTP/2 200\n\n", "SSH-2.0\n\n", "HTTP/1.1 999 X\n\n", "HTTP/1.1 200 OK\nbad\n\n",
            "HTTP/1.1 200 OK\nContent-Length: 5\nContent-Length: 6\n\n", "HTTP/1.1 200 OK\n" + "A: ${"b".repeat(1000)}\n".repeat(20) + "\n"))
            assertThrows(text.take(40), IOException::class.java) { head(text) }
    }

    @Test fun requestsStayInTheirLane() {
        for (path in listOf("/pc/../x", "/other", "/pc/a b", "/pc/a\r\nX: y", "https://x/pc/a"))
            assertThrows(IllegalArgumentException::class.java) { Request(path, 1) }
    }
}
