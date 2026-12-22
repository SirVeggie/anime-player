package dev.anime.player

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Base64

private val hex32 = Regex("[0-9a-f]{32}")
private val hex64 = Regex("[0-9a-f]{64}")

internal fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
    .joinToString("") { "%02x".format(it) }

/** How to reach one PC and recognise it. Everything here came from outside the app. */
internal data class Peer(val name: String, val cert: String, val addresses: List<String>, val relay: Relay?) {
    init { require(hex64.matches(cert)) }
}

internal data class Relay(val host: String, val port: Int, val id: String) {
    init { require(hex32.matches(id)) }
    val url get() = "https://$host" + if (port == 443) "" else ":$port"

    companion object {
        /** Only a plain https origin. */
        fun parse(url: String, id: String): Relay {
            val uri = URI(url)
            require(url.length <= 300 && uri.scheme == "https" && uri.rawUserInfo == null && uri.rawQuery == null &&
                uri.rawFragment == null && uri.rawPath.orEmpty() in listOf("", "/"))
            val host = requireNotNull(uri.host).lowercase()
            require(Regex("[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?").matches(host))
            require(uri.port == -1 || uri.port in 1..65535)
            return Relay(host, if (uri.port == -1) 443 else uri.port, id)
        }
    }
}

/** A link the user opened or pasted. [code] works once. */
internal class Offer(val peer: Peer, val code: String)

/** The text is safe to show. It never contains any of the link. */
internal class BadLink(message: String) : Exception(message)

internal object PairingLink {
    const val MAX_ADDRESSES = 16

    /** Accepts SITE/pair#payload and kinokoi://pair#payload. */
    fun parse(text: String, site: String = BuildConfig.SITE): Offer {
        val link = text.trim()
        val payload = listOf("$site/pair#", "kinokoi://pair#", "kinokoi://pair/#")
            .firstOrNull { link.startsWith(it) }?.let(link::removePrefix)
        // Parser errors quote their input, so none of them may leave this function.
        val offer = if (payload == null || payload.length > 4096) null else try {
            decode(payload)
        } catch (e: BadLink) { throw e } catch (_: Exception) { null }
        return offer ?: throw BadLink("That isn’t a valid pairing link. Make a new one on the PC.")
    }

    private fun decode(payload: String): Offer {
        require(Regex("[A-Za-z0-9_-]+").matches(payload))
        val text = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(Base64.getUrlDecoder().decode(payload))).toString()
        val tokens = JSONTokener(text)
        val json = tokens.nextValue() as JSONObject
        require(tokens.nextClean() == 0.toChar())
        val version = json.get("v") as Int
        if (version > 1) throw BadLink("This link needs a newer Kinokoi. Update the app and try again.")
        require(version == 1)
        val list = json.get("addresses") as JSONArray
        require(list.length() <= MAX_ADDRESSES)
        val addresses = (0 until list.length()).map { list.get(it) as String }
        addresses.forEach { require(usable(it)) }
        val relay = if (!json.has("relay")) null else (json.get("relay") as JSONObject)
            .let { Relay.parse(it.get("url") as String, it.get("host") as String) }
        require(addresses.isNotEmpty() || relay != null)
        val code = json.get("code") as String
        require(hex32.matches(code))
        return Offer(Peer(cleanName(json.get("name") as String), json.get("cert") as String, addresses.distinct(), relay), code)
    }

    /** Drops characters that could break up or reorder the text around the name. */
    fun cleanName(raw: String): String {
        val out = StringBuilder()
        var count = 0
        var at = 0
        while (at < raw.length && count < 64) {
            val c = raw.codePointAt(at)
            at += Character.charCount(c)
            when (Character.getType(c).toByte()) {
                Character.CONTROL, Character.FORMAT, Character.SURROGATE, Character.UNASSIGNED,
                Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR -> continue
            }
            out.appendCodePoint(c)
            count++
        }
        return out.toString().trim().also { require(it.isNotEmpty()) }
    }

    /** Numeric only, so reading an address never asks DNS. */
    fun socketAddress(text: String): InetSocketAddress {
        val v4 = Regex("""((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})""").matchEntire(text)
        val v6 = Regex("""\[([0-9a-fA-F:.]{2,45})]:(\d{1,5})""").matchEntire(text)
        val (host, port) = requireNotNull(v4 ?: v6).destructured
        if (v4 != null) require(host.split('.').all { it.toInt() <= 255 }) else require(':' in host)
        require(port.toInt() in 1..65535)
        return InetSocketAddress(InetAddress.getByName(host), port.toInt())
    }

    /** A PC never lives on this device itself. */
    fun usable(text: String) = runCatching {
        val ip = socketAddress(text).address
        !ip.isLoopbackAddress && !ip.isAnyLocalAddress && !ip.isMulticastAddress && ip.hostAddress != "255.255.255.255"
    }.getOrDefault(false)
}
