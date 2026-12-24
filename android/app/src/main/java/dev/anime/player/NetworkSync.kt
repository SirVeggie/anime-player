package dev.anime.player

import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.util.Log
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Merges progress and categories with the paired PC. The newest change wins, with the same clocks as [OfflineSync].
 * Owned by [Library], so it runs on the library's thread.
 */
internal class NetworkMerge(
    private val db: SQLiteDatabase,
    private val overrides: SharedPreferences,
    private val clocks: SharedPreferences,
    private val timing: SharedPreferences
) {
    private class Names {
        /** Where the progress of each episode is kept. Hand-copied files have no key and keep their own. */
        val rows = mutableMapOf<String, MutableSet<String>>()
        /** What each series is called here, and in the PC library. */
        val titles = mutableMapOf<String, MutableSet<String>>()
    }

    private fun names(catalog: JSONObject?): Names {
        val names = Names()
        val files = mutableMapOf<String, String>()
        catalog?.optJSONArray("files")?.let { list ->
            for (i in 0 until list.length()) list.getJSONObject(i).let { f ->
                f.optString("episodeId").takeIf { it.isNotEmpty() }?.let { files[f.getString("id")] = it }
            }
        }
        val series = mutableMapOf<String, MutableSet<String>>()
        db.rawQuery("SELECT id,key,series FROM episodes", null).use {
            while (it.moveToNext()) {
                val id = it.getString(0)
                val key = it.getString(1)
                val episode = key ?: timing.getString("pc:$id", null)?.let(files::get) ?: continue
                names.rows.getOrPut(episode) { mutableSetOf() }.add(key ?: id)
                series.getOrPut(it.getString(2)) { mutableSetOf() }.add(episode.substringBefore('#'))
            }
        }
        // A name that covers several PC series can't follow either.
        for ((title, ids) in series) if (ids.size == 1) names.titles.getOrPut(ids.single()) { mutableSetOf() }.add(title)
        catalog?.optJSONArray("series")?.let { list ->
            for (i in 0 until list.length()) list.getJSONObject(i).let { s ->
                if (s.has("id")) names.titles.getOrPut(s.getString("id")) { mutableSetOf() }.add(s.getString("series"))
            }
        }
        return names
    }

    private fun stored(): MutableMap<String, JSONObject> {
        val all = mutableMapOf<String, JSONObject>()
        db.rawQuery("SELECT id,position,duration,updated,watched FROM progress", null).use {
            while (it.moveToNext()) {
                val pos = it.getDouble(1)
                val dur = maxOf(pos, it.getDouble(2))
                all[it.getString(0)] = JSONObject().put("position", pos).put("duration", dur).put("updated", it.getLong(3))
                    .put("watched", if (it.isNull(4)) OfflineSync.finished(pos, dur) else it.getInt(4) != 0)
            }
        }
        return all
    }

    private fun write(id: String, p: JSONObject) = db.execSQL("INSERT OR REPLACE INTO progress(id,position,duration,updated,watched) VALUES(?,?,?,?,?)",
        arrayOf<Any>(id, p.getDouble("position"), p.getDouble("duration"), p.getLong("updated"), if (p.getBoolean("watched")) 1 else 0))

    /** Categories chosen before there were clocks count as old, and no choice as never. */
    private fun clock(title: String) = clocks.getLong(title, if (overrides.contains(title)) 1 else -1)

    private fun choose(title: String, c: JSONObject) {
        overrides.edit().putString(title, c.getString("name")).apply()
        clocks.edit().putLong(title, c.getLong("updated")).apply()
    }

    class Result(val changed: Boolean, val episodes: Map<String, JSONObject>, val categories: Map<String, JSONObject>)

    /** Takes what is newer on the PC and returns what is newer here. */
    fun exchange(pc: JSONObject, catalog: JSONObject?): Result {
        val library = pc.getString("library") + ":"
        val names = names(catalog)
        val local = stored()
        val theirs = pc.getJSONObject("episodes")
        val outgoing = mutableMapOf<String, JSONObject>()
        var changed = false
        fun rows(episode: String) = names.rows[episode].orEmpty() + episode
        fun newest(episode: String) = rows(episode).mapNotNull(local::get).maxByOrNull { it.getLong("updated") }
        db.beginTransaction()
        try {
            for (episode in theirs.keys()) {
                val p = theirs.getJSONObject(episode)
                if (runCatching { OfflineSync.validate(p) }.isFailure) continue
                if (p.getLong("updated") <= (newest(episode)?.getLong("updated") ?: 0)) continue
                for (row in rows(episode)) write(row, p)
                changed = true
            }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
        for (episode in names.rows.keys + local.keys.filter { '#' in it }) {
            if (!episode.startsWith(library)) continue
            val mine = newest(episode) ?: continue
            val known = theirs.optJSONObject(episode)
            // Opening an episode for a moment says nothing about it.
            if (known == null && mine.getDouble("position") == 0.0 && !mine.getBoolean("watched")) continue
            if (mine.getLong("updated") > (known?.getLong("updated") ?: 0)) outgoing[episode] = mine
        }

        val listed = catalog?.optJSONArray("categories")?.let { a -> (0 until a.length()).map(a::getString) }.orEmpty()
        val chosen = mutableMapOf<String, JSONObject>()
        val categories = pc.getJSONObject("categories")
        for ((id, titles) in names.titles) {
            if (!id.startsWith(library)) continue
            val c = categories.optJSONObject(id)
            val updated = c?.getLong("updated") ?: 0
            for (title in titles) if (c != null && updated > clock(title)) {
                changed = changed || overrides.getString(title, null) != c.getString("name")
                choose(title, c)
            }
            val title = titles.filter(overrides::contains).maxByOrNull(::clock) ?: continue
            val name = overrides.getString(title, null)!!
            // This app's word for having none, not a category to create on the PC.
            if (clock(title) > updated && (name != "Uncategorised" || name in listed))
                chosen[id] = JSONObject().put("updated", clock(title)).put("name", name)
        }
        return Result(changed, outgoing, chosen)
    }

    /** Takes over the PC's answer, except for what changed here since it was sent. Returns whether anything did. */
    fun accept(sent: Result, answer: JSONObject, catalog: JSONObject?): Boolean {
        val names = names(catalog)
        val local = stored()
        var changed = false
        val episodes = answer.getJSONObject("episodes")
        for ((episode, mine) in sent.episodes) {
            val p = episodes.optJSONObject(episode) ?: continue
            val stamp = mine.getLong("updated")
            if (p.getLong("updated") == stamp || runCatching { OfflineSync.validate(p) }.isFailure) continue
            for (row in names.rows[episode].orEmpty() + episode) {
                if ((local[row]?.getLong("updated") ?: 0) > stamp) continue
                write(row, p)
                changed = true
            }
        }
        val categories = answer.getJSONObject("categories")
        for ((id, mine) in sent.categories) {
            val c = categories.optJSONObject(id) ?: continue
            for (title in names.titles[id].orEmpty()) if (clock(title) <= mine.getLong("updated")) {
                changed = changed || overrides.getString(title, null) != c.getString("name")
                choose(title, c)
            }
        }
        return changed
    }
}

/** Runs the exchange with the PC on its own thread, so downloads never hold it up. */
internal class NetworkSync(
    private val request: (Request, Cancel) -> Reply,
    private val exchange: (JSONObject) -> NetworkMerge.Result,
    private val accept: (NetworkMerge.Result, JSONObject) -> Unit,
    private val report: (String) -> Unit
) : AutoCloseable {
    private companion object {
        const val PATH = "/pc/progress"
        const val LIMIT = 16 * 1024 * 1024
        /** Keeps a request well below what the PC takes. */
        const val BATCH = 300
    }

    private val worker = Executors.newSingleThreadExecutor()
    private val waiting = AtomicBoolean()
    private val cancel = Cancel()
    /** The PC's last answer, brought up to date with what was sent since. */
    private var known: JSONObject? = null
    private var revision = ""

    /** Syncs soon. Calls that come in before it starts share one run. */
    fun start() {
        if (worker.isShutdown || waiting.getAndSet(true)) return
        runCatching {
            worker.execute {
                waiting.set(false)
                try {
                    run()
                } catch (e: Exception) {
                    if (!cancel.cancelled) Log.w("NetworkSync", "Cannot sync: ${e.javaClass.simpleName}")
                }
            }
        }
    }

    /** Another PC may answer next. */
    fun forget() {
        runCatching { worker.execute { known = null; revision = "" } }
    }

    internal fun run() {
        val path = if (known == null) PATH else "$PATH/$revision"
        val reply = request(Request(path, LIMIT, timeout = 20_000), cancel)
        when (reply.code) {
            200 -> {
                known = JSONObject(String(reply.body))
                revision = sha256(reply.body).take(16)
            }
            204 -> Unit
            404 -> return report("old")
            else -> throw IOException("PC returned ${reply.code}")
        }
        val pc = known!!
        val changes = exchange(pc)
        val parts = changes.episodes.entries.chunked(BATCH).map { part -> part.associate { it.toPair() } }
        for ((i, part) in parts.ifEmpty { listOf(emptyMap()) }.withIndex()) {
            val sent = NetworkMerge.Result(false, part, if (i == 0) changes.categories else emptyMap())
            if (sent.episodes.isEmpty() && sent.categories.isEmpty()) break
            val body = JSONObject().put("episodes", JSONObject(sent.episodes)).put("categories", JSONObject(sent.categories)).toString().toByteArray()
            val answer = request(Request(PATH, LIMIT, post = true, body = body, timeout = 20_000,
                headers = mapOf("X-Anime-Action" to "sync", "Content-Type" to "application/json")), cancel)
            if (answer.code != 200) throw IOException("PC returned ${answer.code}")
            val json = JSONObject(String(answer.body))
            accept(sent, json)
            // What the PC doesn't know was deleted there. Remember it as sent, so it isn't tried every time.
            for ((group, entries) in listOf("episodes" to sent.episodes, "categories" to sent.categories))
                for ((id, mine) in entries) pc.getJSONObject(group).put(id, json.getJSONObject(group).optJSONObject(id) ?: mine)
        }
        report("ok")
    }

    override fun close() {
        cancel.cancel()
        worker.shutdown()
    }
}
