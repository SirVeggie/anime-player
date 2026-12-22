package dev.anime.player

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import javax.net.ssl.SSLSocketFactory
import kotlin.concurrent.thread

private const val LAN_LIMIT = 1500

/** Finds a way to one PC and keeps a few connections to it open. */
internal class Dialer(peer: Peer, private val relayTls: SSLSocketFactory, private val onRoute: () -> Unit = {}) : Closeable {
    private sealed interface Way
    private data class Lan(val address: String) : Way
    private data object Relayed : Way
    private class Search(val failure: IOException?, val at: Long)

    private val pinned = PinnedTls(peer.cert)
    private val searching = ReentrantLock()
    private val idle = ArrayDeque<Wire>()
    private var good: Way? = null
    private var epoch = 0
    private var closed = false
    private var last = Search(null, 0)

    /** How the PC was last reached. Null when it wasn't. */
    @Volatile var route: Route? = null
        private set

    var addresses: List<String> = peer.addresses
        @Synchronized get
        @Synchronized private set

    private var relay: Relay? = peer.relay
        @Synchronized get

    /** New addresses are tried on the next connection. */
    fun update(next: List<String>, nextRelay: Relay?) {
        synchronized(this) {
            relay = nextRelay
            if (next == addresses) return
            addresses = next
            if (good !is Relayed) return
        }
        restart()
    }

    /** Forgets what worked, so the next request looks on this network first. */
    fun restart() {
        val old = synchronized(this) {
            epoch++
            good = null
            last = Search(null, 0)
            idle.toList().also { idle.clear() }
        }
        old.forEach(Wire::close)
    }

    override fun close() {
        synchronized(this) { closed = true }
        restart()
    }

    private fun take(): Wire? {
        while (true) {
            val wire = synchronized(this) { idle.removeLastOrNull() } ?: return null
            if (System.nanoTime() - wire.idleSince < 50_000_000_000) return wire
            wire.close()
        }
    }

    private fun give(wire: Wire) {
        wire.idleSince = System.nanoTime()
        val kept = synchronized(this) { (!closed && wire.epoch == epoch && idle.size < 4).also { if (it) idle.addLast(wire) } }
        if (!kept) wire.close()
    }

    private fun run(wire: Wire, request: Request, token: String?, cancel: Cancel): Reply {
        var reusable = false
        try {
            cancel.hold(wire.raw)
            val (reply, keep) = exchange(wire, request, token)
            reusable = keep
            return reply
        } finally {
            cancel.release(wire.raw)
            if (reusable && !cancel.cancelled) give(wire) else wire.close()
        }
    }

    /** [eager] requests always look for the PC. Others give up at once when it was just out of reach. */
    fun request(request: Request, token: String?, cancel: Cancel = Cancel(), eager: Boolean = true): Reply {
        cancel.check()
        // The PC may have closed an idle connection. Asking again is safe unless the request changes something.
        if (!request.post) take()?.let { wire ->
            try {
                return run(wire, request, token, cancel)
            } catch (e: IOException) {
                cancel.check()
                if (e is SocketTimeoutException) throw e
                synchronized(this) { idle.toList().also { idle.clear() } }.forEach(Wire::close)
            }
        }
        return run(connect(cancel, eager), request, token, cancel)
    }

    private fun connect(cancel: Cancel, eager: Boolean): Wire {
        val known = synchronized(this) { good }
        if (known != null) attempt(known, cancel)?.let { return it }
        val started = System.nanoTime()
        while (!searching.tryLock(100, TimeUnit.MILLISECONDS)) cancel.check()
        try {
            val (now, before) = synchronized(this) { good to last }
            before.failure?.let {
                val recent = before.at - started > 0 || !eager && System.nanoTime() - before.at < 30_000_000_000
                if (recent) throw it
            }
            // Another request may have found the PC while this one waited.
            if (now != null && now != known) attempt(now, cancel)?.let { return it }
            return search(cancel)
        } finally { searching.unlock() }
    }

    /** Null when a way that used to work doesn't any more. */
    private fun attempt(way: Way, cancel: Cancel): Wire? = try {
        open(way, cancel)
    } catch (e: IOException) {
        cancel.check()
        synchronized(this) { if (good == way) good = null }
        null
    }

    private fun search(cancel: Cancel): Wire {
        val epoch = synchronized(this) { epoch }
        var wrong = false
        var failure: IOException? = null
        val found = try {
            race(cancel) { wrong = true } ?: relay?.let { Relayed to open(Relayed, cancel) }
        } catch (e: IOException) {
            cancel.check()
            wrong = wrong || isWrongCertificate(e)
            failure = e
            null
        }
        if (found != null) {
            synchronized(this) { if (epoch == this.epoch) good = found.first }
            routed(found.second.route)
            return found.second
        }
        val error = when {
            wrong -> Unreachable("Another device answered instead of your PC. If you reinstalled Kinokoi on the PC, pair again.")
            failure is Unreachable -> failure
            relay != null -> Unreachable("Couldn’t reach your PC. Check your connection and that Kinokoi is open on the PC.")
            else -> Unreachable("Couldn’t reach your PC. Check that Kinokoi is open on it, that its firewall allows Kinokoi, and that both are on the same network.")
        }
        synchronized(this) { if (epoch == this.epoch) last = Search(error, System.nanoTime()) }
        routed(null)
        throw error
    }

    private fun routed(next: Route?) {
        if (route == next) return
        route = next
        onRoute()
    }

    /** Tries all addresses at once. The first with the right certificate wins, the rest are closed. */
    private fun race(cancel: Cancel, onWrong: () -> Unit): Pair<Way, Wire>? {
        val list = addresses
        val group = Cancel()
        val results = LinkedBlockingQueue<Result<Pair<Way, Wire>>>()
        for (address in list) thread(isDaemon = true, name = "find-pc") {
            results.put(runCatching { Lan(address) to open(Lan(address), group, keepHeld = true) })
        }
        val end = System.nanoTime() + LAN_LIMIT * 1_000_000L
        var left = list.size
        try {
            while (left > 0) {
                cancel.check()
                val wait = end - System.nanoTime()
                if (wait <= 0) break
                val result = results.poll(minOf(wait, 100_000_000), TimeUnit.NANOSECONDS) ?: continue
                left--
                result.onSuccess {
                    group.release(it.second.raw)
                    return it
                }.onFailure { if (isWrongCertificate(it)) onWrong() }
            }
            return null
        } finally { group.cancel() }
    }

    private fun open(way: Way, cancel: Cancel, keepHeld: Boolean = false): Wire {
        val epoch = synchronized(this) { epoch }
        val raw = when (way) {
            is Lan -> cancel.hold(Socket()).also {
                try { it.connect(PairingLink.socketAddress(way.address), LAN_LIMIT) }
                catch (e: Exception) { cancel.release(it); hangUp(it); throw e }
                it.tcpNoDelay = true
            }
            Relayed -> openRelay(relay!!, relayTls, cancel)
        }
        try {
            val route = if (way is Lan) Route.LAN else Route.RELAY
            return Wire(raw, pinned.wrap(raw, if (way is Lan) LAN_LIMIT else 12_000), route, epoch)
        } catch (e: Exception) {
            hangUp(raw)
            throw e
        } finally {
            if (!keepHeld) cancel.release(raw)
        }
    }
}

/** The pairing with one PC and every request to it. Lives as long as the process. */
internal class PcLink(private val store: PairingStore,
                      private val relayTls: SSLSocketFactory = SSLSocketFactory.getDefault() as SSLSocketFactory,
                      private val usable: (String) -> Boolean = PairingLink::usable) {
    /** Called on any thread whenever [state] changes. */
    @Volatile var listener: (() -> Unit)? = null
    @Volatile var onNetwork: (() -> Unit)? = null

    private class Active(val pairing: Pairing, val dialer: Dialer)
    private class Question(val id: Int, val offer: Offer) {
        var busy = false
        var expired = false
        var error: String? = null
        val cancel = Cancel()
    }

    private var active: Active? = null
    private var question: Question? = null
    private var questions = 0
    init {
        active = store.load()?.let { Active(it, dialer(it.peer)) }
    }

    private fun dialer(peer: Peer) = Dialer(peer, relayTls, ::changed)

    private fun changed() { listener?.invoke() }

    val paired get() = synchronized(this) { active?.pairing?.token != null }

    /** What the UI may know. No addresses, codes or tokens. */
    @Synchronized fun state(): JSONObject {
        val pairing = active?.pairing
        val json = JSONObject().put("type", "link").put("state", when {
            pairing == null -> "none"
            pairing.token != null -> "paired"
            pairing.removed -> "removed"
            else -> "lost"
        })
        pairing?.let { json.put("name", it.peer.name).put("manage", it.manage) }
        active?.dialer?.route?.let { json.put("route", it.name.lowercase()) }
        question?.let { q ->
            json.put("offer", JSONObject().put("id", q.id).put("name", q.offer.peer.name).put("busy", q.busy)
                .put("expired", q.expired).put("error", q.error)
                .put("replaces", pairing?.takeIf { it.peer.cert != q.offer.peer.cert }?.peer?.name))
        }
        return json
    }

    /** Keeps the link until the user has answered. Throws [BadLink]. */
    fun offer(text: String) {
        val offer = PairingLink.parse(text)
        synchronized(this) {
            if (question?.busy == true) return
            question = Question(++questions, offer)
        }
        changed()
    }

    fun dismiss(id: Int) {
        val old = synchronized(this) { question?.takeIf { it.id == id }?.also { question = null } } ?: return
        old.cancel.cancel()
        changed()
    }

    /** Trades the code for a token. Returns whether another PC was replaced, or null when it didn't work. */
    fun pair(id: Int, device: String): Boolean? {
        val q = synchronized(this) {
            question?.takeIf { it.id == id && !it.busy && !it.expired }?.also { it.busy = true; it.error = null }
        } ?: return null
        changed()
        val peer = q.offer.peer
        val dialer = dialer(peer)
        var replaced: Boolean? = null
        var failure: String? = null
        var answered = false
        try {
            val body = JSONObject().put("code", q.offer.code).put("name", device).toString().toByteArray()
            val reply = dialer.request(Request("/pc/pair", 4096, post = true, headers = mapOf("Content-Type" to "application/json"),
                body = body, timeout = 15_000), null, q.cancel)
            when (reply.code) {
                200 -> {
                    answered = true
                    val token = JSONObject(String(reply.body)).getString("token")
                    require(Regex("[0-9a-f]{64}").matches(token))
                    val pairing = Pairing(peer, token)
                    val old = synchronized(this) {
                        q.cancel.check()
                        store.save(pairing)
                        replaced = active != null && active?.pairing?.peer?.cert != peer.cert
                        if (question === q) question = null
                        active.also { active = Active(pairing, dialer) }
                    }
                    old?.dialer?.close()
                }
                403 -> {
                    q.expired = true
                    failure = "This code has expired or was already used. Make a new one on the PC."
                }
                else -> failure = "The PC refused to pair (code ${reply.code}). Try again."
            }
        } catch (e: Exception) {
            // Only the type. The answer could hold the token.
            Log.w("PcLink", "Pairing failed: ${e.javaClass.simpleName}")
            failure = when {
                answered -> "Couldn’t save the pairing on this device. Make a new code on the PC and try again."
                e is Unreachable -> e.message
                else -> "The connection was lost. Try again, or make a new code on the PC."
            }
            q.expired = answered
        }
        if (replaced == null) dialer.close()
        synchronized(this) {
            q.busy = false
            q.error = failure
        }
        changed()
        return replaced
    }

    fun unpair() {
        val old = synchronized(this) {
            store.clear()
            question = null
            active.also { active = null }
        }
        old?.dialer?.close()
        changed()
    }

    /** Looks on this network again, for example when the phone came home or the user asks. */
    fun restart(onlyRelay: Boolean = false) {
        val dialer = synchronized(this) { active?.dialer } ?: return
        if (!onlyRelay || dialer.route == Route.RELAY) dialer.restart()
    }

    fun request(request: Request, cancel: Cancel = Cancel(), eager: Boolean = true): Reply {
        val now = synchronized(this) { active } ?: error("Pair a PC first. Open Data & Storage to see how.")
        val token = now.pairing.token ?: error(again(now.pairing))
        val reply = now.dialer.request(request, token, cancel, eager)
        if (reply.code != 401) return reply
        val removed = now.pairing.copy(token = null, manage = false, removed = true)
        synchronized(this) {
            // A pairing made in the meantime stays.
            if (active === now) {
                active = Active(removed, now.dialer)
                runCatching { store.save(removed) }.onFailure { store.clear() }
            }
        }
        now.dialer.close()
        changed()
        error(again(removed))
    }

    private fun again(pairing: Pairing) = if (pairing.removed) "${pairing.peer.name} removed this device. Pair it again."
        else "Pair with ${pairing.peer.name} again."

    /** Refreshes the PC's name and addresses. */
    fun hello(cancel: Cancel = Cancel()) {
        val now = synchronized(this) { active }
        val reply = request(Request("/pc/hello", 16 * 1024, timeout = 15_000), cancel)
        if (reply.code != 200) throw IOException("PC returned ${reply.code}")
        val json: JSONObject
        val relay: Relay?
        val (name, addresses, manage) = try {
            json = JSONObject(String(reply.body))
            // A PC can join or leave the relay after pairing. Older ones don't say.
            relay = if (!json.has("relay")) now?.pairing?.peer?.relay
                else json.optJSONObject("relay")?.let { Relay.parse(it.getString("url"), it.getString("host")) }
            val list = json.getJSONArray("addresses")
            Triple(PairingLink.cleanName(json.getString("name")), (0 until list.length()).map { list.getString(it) }.filter(usable)
                .distinct().take(PairingLink.MAX_ADDRESSES), json.optBoolean("manage"))
        } catch (e: Exception) { throw IOException("PC sent an unreadable answer") }
        synchronized(this) {
            val current = active ?: return
            if (current !== now) return
            // Without any address the saved ones are still the best guess.
            val peer = current.pairing.peer.let { it.copy(name = name, addresses = addresses.ifEmpty { it.addresses }, relay = relay) }
            val next = current.pairing.copy(peer = peer, manage = manage)
            if (next == current.pairing) return
            current.dialer.update(peer.addresses, relay)
            runCatching { store.save(next) }.onFailure { Log.w("PcLink", "Cannot save the new addresses") }
            active = Active(next, current.dialer)
        }
        changed()
    }

    companion object {
        private var shared: PcLink? = null

        @Synchronized fun get(context: Context): PcLink = shared ?: PcLink(PairingStore(context.applicationContext.noBackupFilesDir)).also {
            shared = it
            it.watch(context.applicationContext)
        }
    }

    private fun watch(context: Context) {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return
        runCatching {
            var current = manager.activeNetwork
            manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (network == current) return
                    current = network
                    restart()
                    onNetwork?.invoke()
                }
                override fun onLost(network: Network) { if (network == current) current = null }
            })
        }.onFailure { Log.w("PcLink", "Cannot watch the network", it) }
    }
}
