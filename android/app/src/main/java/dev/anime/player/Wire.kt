package dev.anime.player

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509ExtendedTrustManager
import kotlin.concurrent.thread

private const val HEAD_LIMIT = 16 * 1024

/** The PC can't be reached right now. The message is written for the user. */
internal class Unreachable(message: String) : IOException(message)

/** Wakes a thread blocked on the socket on every platform, also below a TLS layer. */
internal fun hangUp(socket: Socket) {
    runCatching { socket.shutdownInput() }
    runCatching { socket.shutdownOutput() }
    runCatching { socket.close() }
}

/** Stops one request from another thread, whatever it is waiting for. */
internal class Cancel {
    private val sockets = mutableSetOf<Socket>()
    @Volatile var cancelled = false
        private set

    fun check() { if (cancelled) throw IOException("Cancelled") }
    fun <T : Socket> hold(socket: T): T {
        synchronized(sockets) { if (!cancelled) { sockets.add(socket); return socket } }
        hangUp(socket)
        throw IOException("Cancelled")
    }
    fun release(socket: Socket) { synchronized(sockets) { sockets.remove(socket) } }
    fun cancel() {
        val open = synchronized(sockets) {
            cancelled = true
            sockets.toList().also { sockets.clear() }
        }
        open.forEach(::hangUp)
    }
}

internal class WrongCertificate : CertificateException("Not the paired certificate")
internal fun isWrongCertificate(e: Throwable) = generateSequence(e) { it.cause }.take(10).any { it is WrongCertificate }

private fun SSLSocket.modern() = apply {
    enabledProtocols = supportedProtocols.filter { it == "TLSv1.2" || it == "TLSv1.3" }.toTypedArray()
}

/** TLS that accepts exactly one certificate and ignores its name and dates. */
internal class PinnedTls(private val sha: String) {
    private fun verify(chain: Array<out java.security.cert.Certificate>?) {
        val leaf = chain?.firstOrNull() ?: throw WrongCertificate()
        if (sha256(leaf.encoded) != sha) throw WrongCertificate()
    }

    private val trust = object : X509ExtendedTrustManager() {
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?) = verify(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?, socket: Socket?) = verify(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?, engine: SSLEngine?) = verify(chain)
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?) = throw WrongCertificate()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?, socket: Socket?) = throw WrongCertificate()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?, engine: SSLEngine?) = throw WrongCertificate()
        override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    }
    private val factory = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory

    fun wrap(raw: Socket, timeout: Int): SSLSocket {
        // A numeric name keeps the server name extension out of the handshake.
        val tls = (factory.createSocket(raw, "127.0.0.1", raw.port, true) as SSLSocket).modern()
        tls.soTimeout = timeout
        tls.startHandshake()
        // Resuming a session skips the trust manager.
        verify(tls.session.peerCertificates)
        return tls
    }
}

/** One pinned connection to the PC. [raw] is the socket below the TLS layer. */
internal class Wire(val raw: Socket, private val tls: SSLSocket, val route: Route, val epoch: Int) : Closeable {
    val input = BufferedInputStream(tls.inputStream, 64 * 1024)
    val output: OutputStream = tls.outputStream
    var idleSince = 0L
    fun timeout(millis: Int) { tls.soTimeout = millis }
    override fun close() {
        hangUp(raw)
        runCatching { tls.close() }
    }
}

internal enum class Route { LAN, RELAY }

internal class Head(val code: Int, private val fields: Map<String, String>, private val keep: Boolean) {
    operator fun get(name: String) = fields[name]
    val reusable get() = keep && this["connection"]?.contains("close", ignoreCase = true) != true
}

internal class Reply(private val head: Head, val body: ByteArray) {
    val code get() = head.code
    operator fun get(name: String) = head[name]
}

internal fun readLine(input: InputStream, limit: Int, deadline: Long = Long.MAX_VALUE): String {
    val line = ByteArrayOutputStream()
    while (true) {
        val b = input.read()
        if (b < 0) throw EOFException("Connection closed")
        if (b == '\n'.code) return line.toString("ISO-8859-1").removeSuffix("\r")
        line.write(b)
        if (line.size() > limit) throw IOException("Response head too large")
        if (deadline != Long.MAX_VALUE && System.nanoTime() > deadline) throw SocketTimeoutException("Response head too slow")
    }
}

/** Reads up to the empty line and not a byte further. */
internal fun readHead(input: InputStream, deadline: Long = Long.MAX_VALUE): Head {
    val status = Regex("""HTTP/1\.([01]) ([1-5]\d\d)( .*)?""").matchEntire(readLine(input, 1024, deadline))
        ?: throw IOException("Not an HTTP response")
    var left = HEAD_LIMIT
    val fields = mutableMapOf<String, String>()
    while (true) {
        val line = readLine(input, left, deadline)
        if (line.isEmpty()) break
        left -= line.length + 2
        val colon = line.indexOf(':')
        if (colon < 1) throw IOException("Malformed response head")
        val name = line.substring(0, colon).lowercase()
        val value = line.substring(colon + 1).trim()
        val old = fields.put(name, value)
        if (old != null && old != value && name in listOf("content-length", "transfer-encoding")) throw IOException("Ambiguous response length")
    }
    return Head(status.groupValues[2].toInt(), fields, status.groupValues[1] == "1")
}

private fun readBody(input: InputStream, head: Head, limit: Int): ByteArray {
    if (head.code < 200 || head.code == 204 || head.code == 304) return ByteArray(0)
    val coding = head["transfer-encoding"]
    if (coding == null) {
        val length = head["content-length"]?.toLongOrNull()
        if (length == null || length !in 0..limit) throw IOException("Unexpected response length")
        return ByteArray(length.toInt()).also { java.io.DataInputStream(input).readFully(it) }
    }
    if (!coding.equals("chunked", ignoreCase = true)) throw IOException("Unknown transfer coding")
    val out = ByteArrayOutputStream()
    while (true) {
        val size = readLine(input, 256).substringBefore(';').trim().toIntOrNull(16) ?: throw IOException("Malformed chunk")
        if (size < 0 || size > limit - out.size()) throw IOException("Unexpected response length")
        if (size == 0) break
        val part = ByteArray(size)
        java.io.DataInputStream(input).readFully(part)
        out.write(part)
        if (readLine(input, 16).isNotEmpty()) throw IOException("Malformed chunk")
    }
    while (readLine(input, 1024).isNotEmpty()) Unit
    return out.toByteArray()
}

internal class Request(val path: String, val limit: Int, val post: Boolean = false, val headers: Map<String, String> = emptyMap(),
                       val body: ByteArray = ByteArray(0), val timeout: Int = 45_000) {
    init { require(Regex("/pc/[A-Za-z0-9/-]{1,200}").matches(path)) }
}

/** Sends one request and reads its whole response. Returns whether the connection can carry another one. */
internal fun exchange(wire: Wire, request: Request, token: String?): Pair<Reply, Boolean> {
    val head = StringBuilder("${if (request.post) "POST" else "GET"} ${request.path} HTTP/1.1\r\nHost: pc\r\nAccept-Encoding: identity\r\n")
    if (token != null) head.append("Authorization: Bearer $token\r\n")
    if (request.post) head.append("Content-Length: ${request.body.size}\r\n")
    for ((name, value) in request.headers) {
        require(value.none { it < ' ' || it > '~' })
        head.append("$name: $value\r\n")
    }
    wire.timeout(request.timeout)
    wire.output.write(head.append("\r\n").toString().toByteArray(Charsets.ISO_8859_1) + request.body)
    wire.output.flush()
    val reply = readHead(wire.input)
    val body = readBody(wire.input, reply, if (reply.code == 200) request.limit else 64 * 1024)
    return Reply(reply, body) to reply.reusable
}

/** Tries every address a name has. */
private fun dial(host: String, port: Int, cancel: Cancel): Socket {
    var failure: IOException? = null
    val addresses = InetAddress.getAllByName(host).take(4)
    for (address in addresses) {
        cancel.check()
        val socket = cancel.hold(Socket())
        try {
            socket.connect(InetSocketAddress(address, port), 5000)
            return socket
        } catch (e: IOException) {
            cancel.release(socket)
            hangUp(socket)
            failure = e
        }
    }
    throw failure ?: IOException("No address")
}

/**
 * Asks the relay for the PC and returns a socket that carries raw bytes to it.
 * TLS to the PC still has to be set up inside. The relay's own certificate is checked normally.
 */
internal fun openRelay(relay: Relay, factory: SSLSocketFactory, cancel: Cancel): Socket {
    val raw = dial(relay.host, relay.port, cancel)
    try {
        val tls = (factory.createSocket(raw, relay.host, relay.port, true) as SSLSocket).modern()
        tls.sslParameters = tls.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
        tls.soTimeout = 10_000
        tls.startHandshake()
        // The relay gives the PC 10 seconds to accept.
        tls.soTimeout = 15_000
        val host = relay.host + if (relay.port == 443) "" else ":${relay.port}"
        tls.outputStream.write(("GET /link/v1/connect/${relay.id} HTTP/1.1\r\nHost: $host\r\n" +
            "Connection: Upgrade\r\nUpgrade: kinokoi-link\r\n\r\n").toByteArray())
        tls.outputStream.flush()
        // The first bytes from the PC can arrive together with the head and stay in this buffer.
        val input = BufferedInputStream(tls.inputStream, 64 * 1024)
        val head = readHead(input, System.nanoTime() + 15_000_000_000)
        when (head.code) {
            101 -> if (!head["upgrade"].equals("kinokoi-link", ignoreCase = true)) throw IOException("Unexpected upgrade")
            404 -> throw Unreachable("Your PC is off or not online. Start Kinokoi on it, then retry.")
            429, 503 -> throw Unreachable("The connection service is busy. Try again in a moment.")
            else -> throw Unreachable("The connection service refused (code ${head.code}). Try again later.")
        }
        tls.soTimeout = 0
        val near = bridge(raw, input, tls.outputStream)
        cancel.release(raw)
        return try { cancel.hold(near) } catch (e: IOException) { hangUp(raw); throw e }
    } catch (e: Exception) {
        cancel.release(raw)
        hangUp(raw)
        throw e
    }
}

/**
 * Some Android versions can't run one TLS session through another, so the inner one gets a real local socket.
 * Everything on it is copied to and from the relay connection.
 */
private fun bridge(raw: Socket, input: InputStream, output: OutputStream): Socket {
    val near = Socket()
    val far = try {
        ServerSocket(0, 4, InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))).use { server ->
            server.soTimeout = 2000
            near.connect(server.localSocketAddress, 2000)
            // Another app could connect first. Only our own end is let in.
            var peer = server.accept()
            while (peer.port != near.localPort) {
                peer.close()
                peer = server.accept()
            }
            peer
        }
    } catch (e: Exception) {
        hangUp(near)
        throw e
    }
    near.tcpNoDelay = true
    far.tcpNoDelay = true
    fun pump(name: String, from: InputStream, to: OutputStream, before: () -> Unit) = thread(isDaemon = true, name = name) {
        try {
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = from.read(buffer)
                if (n < 0) break
                to.write(buffer, 0, n)
                to.flush()
            }
        } catch (_: IOException) {
        } finally {
            before()
            runCatching { far.close() }
            hangUp(raw)
        }
    }
    pump("relay-up", far.getInputStream(), output) {}
    pump("relay-down", input, far.getOutputStream()) { runCatching { far.shutdownOutput() } }
    return near
}
