package dev.anime.player

import java.io.BufferedInputStream
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.security.KeyStore
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocketFactory
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import kotlin.concurrent.thread

private val loopback = InetAddress.getByName("127.0.0.1")

/** A throwaway self-signed certificate. */
internal class TestCert(vararg names: String, expired: Boolean = false) {
    private val store: KeyStore
    init {
        val file = File(Files.createTempDirectory("cert").toFile(), "key.p12")
        val command = mutableListOf(System.getProperty("java.home") + "/bin/keytool", "-genkeypair", "-alias", "pc", "-keyalg", "EC",
            "-groupname", "secp256r1", "-dname", "CN=test", "-storetype", "PKCS12", "-keystore", file.path, "-storepass", "password",
            "-ext", "san=" + names.joinToString(",") { "dns:$it" })
        if (expired) command += listOf("-startdate", "-10d", "-validity", "5")
        val process = ProcessBuilder(command).redirectErrorStream(true).start()
        val output = process.inputStream.readBytes()
        check(process.waitFor() == 0) { String(output) }
        store = KeyStore.getInstance("PKCS12").apply { file.inputStream().use { load(it, "password".toCharArray()) } }
        file.parentFile!!.deleteRecursively()
    }
    val sha = sha256(store.getCertificate("pc").encoded)
    val server: SSLServerSocketFactory by lazy {
        val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store, "password".toCharArray()) }
        SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) }.serverSocketFactory
    }
    /** Trusts this certificate the way a device trusts a public one. */
    val client: SSLSocketFactory by lazy {
        val roots = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null); setCertificateEntry("root", store.getCertificate("pc")) }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(roots) }
        SSLContext.getInstance("TLS").apply { init(null, trust.trustManagers, null) }.socketFactory
    }
}

internal class Seen(val line: String, val headers: Map<String, String>, val body: ByteArray)
internal class Answer(val code: Int, val body: ByteArray = ByteArray(0), val headers: Map<String, String> = emptyMap(), val chunked: Boolean = false)

private fun readRequest(input: InputStream): Seen? {
    fun line(): String? {
        val text = StringBuilder()
        while (true) {
            val b = input.read()
            if (b < 0) return null
            if (b == '\n'.code) return text.toString().trimEnd('\r')
            text.append(b.toChar())
        }
    }
    val first = line() ?: return null
    val headers = generateSequence { line()?.takeIf { it.isNotEmpty() } }.associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
    val body = ByteArray(headers["content-length"]?.toInt() ?: 0)
    java.io.DataInputStream(input).readFully(body)
    return Seen(first, headers, body)
}

internal abstract class TestServer(private val listener: ServerSocket) : AutoCloseable {
    val port = listener.localPort
    val address = "127.0.0.1:$port"
    val connections = AtomicInteger()
    private val open = CopyOnWriteArrayList<Socket>()
    fun start() = thread(isDaemon = true) {
        while (!listener.isClosed) {
            val socket = try { listener.accept() } catch (_: Exception) { break }
            open += socket
            connections.incrementAndGet()
            thread(isDaemon = true) { runCatching { serve(socket) }; runCatching { socket.close() } }
        }
    }
    abstract fun serve(socket: Socket)
    fun drop() { open.forEach { runCatching { it.close() } }; open.clear() }
    override fun close() { listener.close(); drop() }
}

/** Speaks like the desktop service. */
internal class TestPc(cert: TestCert, port: Int = 0, val answer: (Seen) -> Answer) : TestServer(cert.server.createServerSocket(port, 50, loopback)) {
    val seen = CopyOnWriteArrayList<Seen>()
    init { start() }
    override fun serve(socket: Socket) {
        val input = BufferedInputStream(socket.getInputStream())
        while (true) {
            val request = readRequest(input) ?: return
            seen += request
            val reply = answer(request)
            val out = java.io.ByteArrayOutputStream()
            out.write("HTTP/1.1 ${reply.code} Status\r\n".toByteArray())
            for ((name, value) in reply.headers) out.write("$name: $value\r\n".toByteArray())
            if (reply.chunked) {
                out.write("Transfer-Encoding: chunked\r\n\r\n".toByteArray())
                for (part in reply.body.toList().chunked(1000)) {
                    out.write("${part.size.toString(16)}\r\n".toByteArray()); out.write(part.toByteArray()); out.write("\r\n".toByteArray())
                }
                out.write("0\r\n\r\n".toByteArray())
            } else {
                out.write("Content-Length: ${reply.body.size}\r\n\r\n".toByteArray())
                out.write(reply.body)
            }
            socket.getOutputStream().write(out.toByteArray())
            socket.getOutputStream().flush()
        }
    }
}

/** Answers like the public relay and copies bytes to [target]. Null means that the desktop is offline. */
internal class TestRelay(cert: TestCert, @Volatile var target: (() -> Int)?) : TestServer(cert.server.createServerSocket(0, 50, loopback)) {
    val heads = CopyOnWriteArrayList<Seen>()
    /** Everything the phone sent through, still encrypted for the PC. */
    val carried = java.io.ByteArrayOutputStream()
    @Volatile var status = 404
    @Volatile var greeting = ByteArray(0)
    init { start() }
    override fun serve(socket: Socket) {
        val input = BufferedInputStream(socket.getInputStream())
        val out = socket.getOutputStream()
        heads += readRequest(input) ?: return
        val port = target?.invoke()
        if (port == null) {
            out.write("HTTP/1.1 $status Status\r\nContent-Length: 0\r\n\r\n".toByteArray())
            out.flush()
            return
        }
        // One write, so the first bytes of the stream share a packet with the head.
        out.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: kinokoi-link\r\n\r\n".toByteArray() + greeting)
        out.flush()
        val pc = Socket(loopback, port)
        val back = thread(isDaemon = true) {
            runCatching { pc.getInputStream().copyTo(out) }
            runCatching { socket.close() }
        }
        runCatching {
            val buffer = ByteArray(8192)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                synchronized(carried) { carried.write(buffer, 0, n) }
                pc.getOutputStream().write(buffer, 0, n)
            }
        }
        pc.close()
        back.join(2000)
    }
}
