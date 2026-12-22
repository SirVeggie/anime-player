package dev.anime.player

import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.thread

private val local = InetAddress.getByName("127.0.0.1")

private fun join(a: Socket, fromA: InputStream, b: Socket, fromB: InputStream) {
    fun copy(from: InputStream, to: OutputStream) = runCatching {
        val buffer = ByteArray(65536)
        while (true) {
            val n = from.read(buffer)
            if (n < 0) break
            to.write(buffer, 0, n)
            to.flush()
        }
    }.also { runCatching { a.close() }; runCatching { b.close() } }
    thread(isDaemon = true) { copy(fromA, b.getOutputStream()) }
    copy(fromB, a.getOutputStream())
}

/** Ends TLS like the public proxy does and passes everything on. */
private class Front(cert: TestCert, val target: Int) : TestServer(cert.server.createServerSocket(0, 50, local)) {
    init { start() }
    override fun serve(socket: Socket) {
        val server = Socket(local, target)
        join(socket, socket.getInputStream(), server, server.getInputStream())
    }
}

/** The app through the real server from this repository, on a local port. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class RealRelayTest {
    private val server = File(System.getProperty("kinokoi.server").orEmpty())
    private val dir = Files.createTempDirectory("relay").toFile()
    private val site by lazy { TestCert("localhost") }
    private val cert by lazy { TestCert("pc") }
    private val port = ServerSocket(0).use { it.localPort }
    private var process: Process? = null
    private val open = mutableListOf<AutoCloseable>()

    private fun node(vararg args: String) = ProcessBuilder("node", *args).apply {
        environment().putAll(mapOf("KINOKOI_STATE" to dir.path, "PORT" to "$port", "HOST" to "127.0.0.1"))
    }.redirectErrorStream(true).start()

    private fun cli(vararg args: String): String {
        val run = node(File(server, "cli.mjs").path, *args)
        val out = String(run.inputStream.readBytes()).trim()
        assertEquals(out, 0, run.waitFor())
        return out
    }

    @Before fun start() {
        assumeTrue(File(server, "server.mjs").isFile)
        assumeTrue(runCatching { ProcessBuilder("node", "--version").start().waitFor() == 0 }.getOrDefault(false))
        process = node(File(server, "server.mjs").path)
        assertTrue(process!!.inputStream.bufferedReader().readLine().contains("$port"))
    }

    @After fun stop() {
        open.forEach { runCatching { it.close() } }
        process?.destroy()
        process?.waitFor(5, TimeUnit.SECONDS)
        dir.deleteRecursively()
    }

    /** One upgrade the way the desktop app makes it. */
    private fun upgrade(path: String, auth: String): Pair<Socket, InputStream> {
        val socket = Socket(local, port).also { open += it }
        socket.getOutputStream().write(("GET /link/v1/$path HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: kinokoi-link\r\n" +
            "Authorization: Bearer $auth\r\n\r\n").toByteArray())
        val input = BufferedInputStream(socket.getInputStream())
        assertEquals(101, readHead(input).code)
        return socket to input
    }

    /** A desktop that is online: it hands every stream to [pc]. Returns its id and the standing connection. */
    private fun desktop(pc: TestPc): Pair<String, Socket> {
        val body = JSONObject().put("invite", cli("invite", "PC")).toString()
        val host = Socket(local, port).use { socket ->
            socket.getOutputStream().write("POST /link/v1/hosts HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n$body".toByteArray())
            val answer = String(socket.getInputStream().readBytes())
            assertTrue(answer, answer.startsWith("HTTP/1.1 200"))
            JSONObject(answer.substring(answer.indexOf('{'), answer.lastIndexOf('}') + 1))
        }
        val id = host.getString("hostId")
        val auth = id + "." + host.getString("hostKey")
        val (control, lines) = upgrade("control", auth)
        thread(isDaemon = true) {
            runCatching {
                lines.bufferedReader().forEachLine { line ->
                    val message = JSONObject(line)
                    if (message.getString("type") == "open") thread(isDaemon = true) {
                        val (stream, input) = upgrade("accept/" + message.getString("stream"), auth)
                        val service = Socket(local, pc.port)
                        join(stream, input, service, service.getInputStream())
                    }
                }
            }
        }
        return id to control
    }

    @Test fun pairsBrowsesAndDownloadsThroughTheRealRelay() {
        val token = "ab12".repeat(16)
        val content = ByteArray(CHUNK) { (it * 7 + it / 251).toByte() }
        val pc = TestPc(cert) { seen ->
            when {
                seen.line.startsWith("POST /pc/pair ") -> Answer(200, """{"device":"d","token":"$token","name":"My PC"}""".toByteArray())
                seen.headers["authorization"] != "Bearer $token" -> Answer(401)
                " /pc/hello " in seen.line -> Answer(200, """{"name":"My PC","addresses":[],"manage":false}""".toByteArray())
                else -> Answer(200, content, mapOf("X-Chunk-SHA256" to sha256(content)))
            }
        }.also { open += it }
        val front = Front(site, port).also { open += it }
        val (id, control) = desktop(pc)
        val store = PairingStore(File(dir, "phone"), TokenVault { SecretKeySpec(ByteArray(32), "AES") })
        val link = PcLink(store, site.client)
        link.offer("kinokoi://pair#" + Base64.getUrlEncoder().withoutPadding().encodeToString(JSONObject().put("v", 1).put("name", "My PC")
            .put("cert", cert.sha).put("addresses", JSONArray()).put("code", "cd".repeat(16))
            .put("relay", JSONObject().put("url", "https://localhost:${front.port}").put("host", id)).toString().toByteArray()))
        val offer = link.state().getJSONObject("offer").getInt("id")
        assertEquals("${link.state()}", false, link.pair(offer, "Tablet"))
        link.hello()
        assertEquals("relay", link.state().getString("route"))
        fun chunk(at: Int) = link.request(Request("/pc/episode/7-${"ab".repeat(32)}/$at", CHUNK))
        repeat(3) { assertArrayEquals(content, chunk(it * CHUNK).body) }
        // Pairing, hello and the chunks shared one connection.
        assertEquals(1, pc.connections.get())

        // Several at once, as when covers load during a download. Four connections stay for the next requests.
        val results = java.util.concurrent.ConcurrentLinkedQueue<Boolean>()
        List(6) { thread { results += runCatching { chunk(0).body.contentEquals(content) }.getOrDefault(false) } }.forEach { it.join(20_000) }
        assertEquals(List(6) { true }, results.toList())

        // The desktop goes offline.
        control.close()
        pc.drop()
        Thread.sleep(300)
        val error = assertThrows(Unreachable::class.java) { chunk(0) }
        assertTrue(error.message, "off or not online" in error.message!!)
        assertEquals("paired", link.state().getString("state"))
    }

    @Test fun readsAPublishedRelease() {
        val apk = File(dir, "app.apk").apply { writeBytes("PK\u0003\u0004".toByteArray() + ByteArray(300_000) { it.toByte() }) }
        cli("publish", apk.path, "0.7.0", "21")
        val front = Front(site, port).also { open += it }
        fun get(path: String, limit: Int) = ByteArrayOutputStream().also { out ->
            fetchPublic("https://localhost:${front.port}$path", limit, out) { it.sslSocketFactory = site.client; it.setHostnameVerifier { _, _ -> true } }
        }.toByteArray()
        val update = Update.parse(String(get("/android/latest.json", 4096)))
        assertEquals(21, update.code)
        assertEquals("0.7.0", update.version)
        val file = File(dir, "latest.apk").apply { writeBytes(get("/android/latest.apk", update.size)) }
        assertTrue(update.matches(file))
    }
}
