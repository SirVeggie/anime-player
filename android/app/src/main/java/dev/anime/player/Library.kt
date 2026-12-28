package dev.anime.player

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

internal fun persistedPosition(position: Double, duration: Double): Double =
    if (position < 60 && !(duration > 0 && position >= duration)) 0.0 else position

/**
 * Offline library over persisted SAF tree folders. Blocking; call every method from the same
 * background thread. Only deleteOriginal may delete a user-selected document.
 * Progress lives in its own table keyed by a stable episode id (folder + relative path), so it
 * survives rescans and even forgetting and re-adding a folder.
 */
class Library internal constructor(private val context: Context, private val posters: Posters? = null) {
    private val db = Db(context).writableDatabase

    private val categories = context.getSharedPreferences("categories", Context.MODE_PRIVATE)
    private val overrides = context.getSharedPreferences("local-categories", Context.MODE_PRIVATE)

    private val clocks = context.getSharedPreferences("category-clocks", Context.MODE_PRIVATE)

    internal val network by lazy { NetworkMerge(db, overrides, clocks, timing) }

    fun syncProgress(folder: String): Int {
        val tree = checkNotNull(tree(folder)) { "Folder unavailable" }
        scan(setOf(folder))
        return OfflineSync(db, overrides, clocks).sync(tree, folder)
    }

    fun assign(series: String, category: String) {
        clocks.edit().putLong(series, System.currentTimeMillis()).apply()
        val edit = overrides.edit()
        if (category.isBlank()) edit.remove(series) else edit.putString(series, category.trim())
        edit.apply()
    }

    private val timing = context.getSharedPreferences("op-ed", Context.MODE_PRIVATE)

    /** One switch for every series, like the desktop player. */
    fun setAutoSkip(enabled: Boolean) {
        timing.edit().putBoolean("auto", enabled).apply()
    }

    /** Whether the UI fades series and episodes that cannot play from this device. */
    fun setDimAway(enabled: Boolean) {
        categories.edit().putBoolean("dimAway", enabled).apply()
    }

    /** Whether the player turns the screen to match the video. */
    fun setRotate(enabled: Boolean) {
        categories.edit().putBoolean("rotate", enabled).apply()
    }
    val rotate get() = categories.getBoolean("rotate", true)

    /** Whether the sound goes on after the screen is turned off in the player. */
    fun setScreenOff(enabled: Boolean) {
        categories.edit().putBoolean("screenOff", enabled).apply()
    }
    val screenOff get() = categories.getBoolean("screenOff", false)

    /** Seconds of one double tap in the player. */
    val skip get() = categories.getInt("skip", 10)
    fun setSkip(seconds: Int) {
        categories.edit().putInt("skip", seconds.coerceIn(1, 600)).apply()
    }

    /** The order of the library grid, as named in android/ui/sort.ts. */
    fun setSort(value: String) {
        categories.edit().putString("sort", value).apply()
    }

    /** Whether the All tab mixes every category while sorted like this. */
    fun setFlat(sort: String, enabled: Boolean) {
        val flat = categories.getStringSet("flat", null).orEmpty()
        categories.edit().putStringSet("flat", if (enabled) flat + sort else flat - sort).apply()
    }

    // Only match imported videos by unambiguous filenames in both libraries.
    fun updateCategories(data: JSONObject) {
        val titles = data.getJSONArray("series")
        val files = data.getJSONArray("files")
        val byName = mutableMapOf<String, JSONObject?>()
        val byId = mutableMapOf<String, JSONObject>()
        val names = mutableMapOf<String, MutableSet<String>>()
        for (i in 0 until files.length()) {
            val item = files.getJSONObject(i)
            val name = item.getString("name")
            byName[name] = if (byName.containsKey(name)) null else item
            if (item.has("id")) byId[item.getString("id")] = item
            names.getOrPut(item.getString("name")) { mutableSetOf() }.add(item.getString("series"))
        }
        val matches = mutableMapOf<String, MutableSet<String>>()
        db.rawQuery("SELECT series,path FROM episodes", null).use { c ->
            while (c.moveToNext()) {
                val options = names[c.getString(1).substringAfterLast('/')] ?: continue
                matches.getOrPut(c.getString(0)) { mutableSetOf() }.addAll(options)
            }
        }
        val cache = timing.edit()
        val local = mutableListOf<Triple<String, String, String?>>()
        db.rawQuery("SELECT id,path,source FROM episodes", null).use { c ->
            while (c.moveToNext()) local.add(Triple(c.getString(0), c.getString(1).substringAfterLast('/'), c.getString(2)))
        }
        val counts = local.groupingBy { it.second }.eachCount()
        for ((id, name, source) in local) {
            val item = if (id.startsWith("pc-")) byId[id.removePrefix("pc-")] else byId[source] ?: byName[name]?.takeIf { counts[name] == 1 }
            if (item != null && item.has("id")) {
                cache.putString("pc:$id", item.getString("id"))
                cache.putString("title:$id", item.getString("series"))
                cache.putString("segments:$id", item.optJSONArray("segments")?.toString() ?: "[]")
            } else if (!id.startsWith("pc-")) {
                cache.remove("pc:$id").remove("title:$id")
                if (byName.containsKey(name)) cache.remove("segments:$id")
            }
        }
        cache.apply()
        val edit = categories.edit().putString("order", data.getJSONArray("categories").toString())
        for ((name, candidates) in matches) {
            if (candidates.size == 1) edit.putString("alias:$name", candidates.first())
            else edit.remove("alias:$name")
        }
        for (i in 0 until titles.length()) {
            val item = titles.getJSONObject(i)
            edit.putString("meta:" + item.getString("series"), item.toString())
        }
        edit.apply()
    }

    /** Registers a tree URI (permission already taken by the caller) and scans it. Returns the folder id. */
    fun add(uri: Uri): String {
        val id = hash(uri.toString())
        status.remove(id)
        val name = runCatching { rootName(uri) }.getOrNull() ?: uri.lastPathSegment?.substringAfterLast(':')?.substringAfterLast('/') ?: "Folder"
        db.insertWithOnConflict("folders", null, ContentValues().apply {
            put("id", id); put("uri", uri.toString()); put("name", name)
        }, SQLiteDatabase.CONFLICT_REPLACE)
        scanFolder(id, uri) // throws if unreadable; the folder stays registered for later rescans
        return id
    }

    /**
     * Removes a folder and its episodes from the library and releases its persisted grants.
     * Files and saved progress are left alone.
     */
    fun forget(id: String) {
        val uri = db.rawQuery("SELECT uri FROM folders WHERE id=?", arrayOf(id)).use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
        status.remove(id)
        partials.remove(id)
        db.beginTransaction()
        try {
            db.delete("subtitles", "episode IN (SELECT id FROM episodes WHERE folder=?)", arrayOf(id))
            db.delete("episodes", "folder=?", arrayOf(id))
            db.delete("folders", "id=?", arrayOf(id))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        if (uri != null && folders().none { it.second == uri }) runCatching {
            context.contentResolver.releasePersistableUriPermission(Uri.parse(uri),
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        }
    }

    fun close() = db.close()

    private val status = mutableMapOf<String, Tree.Status>()

    internal fun tree(id: String): Tree? = folders().find { it.first == id }?.let { Tree(context, Uri.parse(it.second)) }

    /** Checks every folder's connection and access. Returns the folders that became readable. */
    fun reconnect(): Set<String> = folders().mapNotNullTo(mutableSetOf()) { (id, uri) ->
        val now = Tree(context, Uri.parse(uri)).status()
        val before = status.put(id, now)
        id.takeIf { readable(now) && !readable(before) }
    }

    private fun readable(s: Tree.Status?) = s == Tree.Status.READY || s == Tree.Status.READONLY

    /** False when an episode's folder is unplugged or no longer allowed. Private downloads are always here. */
    fun reachable(id: String): Boolean {
        val folder = db.rawQuery("SELECT folder FROM episodes WHERE id=?", arrayOf(id)).use {
            if (it.moveToFirst()) it.getString(0) else return false
        }
        return folder == "pc" || tree(folder)?.let { readable(it.status()) } == true
    }

    /** {id,name,volume,volumeName,status,free,total,used} per folder. Unknown capacity is left out. */
    internal fun locations(): List<JSONObject> = folders().map { (id, uri) ->
        val tree = Tree(context, Uri.parse(uri))
        val now = tree.status()
        val space = if (readable(now)) tree.space() else null
        db.rawQuery("SELECT f.name, SUM(e.size) FROM folders f LEFT JOIN episodes e ON e.folder=f.id WHERE f.id=?", arrayOf(id)).use { c ->
            c.moveToFirst()
            JSONObject().put("id", id).put("name", c.getString(0)).put("used", c.getLong(1)).put("volume", tree.volume)
                .put("removable", tree.removable).put("volumeName", tree.volumeName()).put("status", now.name.lowercase())
                .put("free", space?.free).put("total", space?.total)
        }
    }

    /**
     * Rescans every folder, or only [ids]. An unplugged folder is skipped and keeps its rows. So does one
     * that can't be read; once all folders are done, failures are thrown together as one [ScanException].
     */
    fun scan(ids: Set<String>? = null) {
        reconnect()
        val failed = ArrayList<Pair<String, Exception>>()
        for ((id, uri) in folders()) {
            if ((ids != null && id !in ids) || status[id] == Tree.Status.DISCONNECTED) continue
            try { scanFolder(id, Uri.parse(uri)) } catch (e: Exception) { failed += id to e }
        }
        if (failed.isNotEmpty()) throw ScanException(failed)
    }

    class ScanException(val failures: List<Pair<String, Exception>>) : Exception(
        "Could not scan ${failures.size} folder(s): " + failures.joinToString("; ") { it.second.message ?: it.second.toString() },
        failures.first().second,
    )

    /** {type:"library",folders,episodes}; the caller adds `scanning`. */
    fun snapshot(artwork: Artwork? = null): JSONObject {
        val first = mutableMapOf<String, Pair<String, Uri>>()
        val writable = context.contentResolver.persistedUriPermissions.filter { it.isWritePermission }
            .mapTo(hashSetOf()) { hash(it.uri.toString()) }
        if (folders().any { it.first !in status }) reconnect()
        val roots = mutableMapOf<String, String>()
        val folders = JSONArray()
        db.rawQuery("SELECT id, name FROM folders ORDER BY name COLLATE NOCASE", null).use { c ->
            while (c.moveToNext()) {
                roots[c.getString(0)] = c.getString(1)
                folders.put(JSONObject().put("id", c.getString(0)).put("name", c.getString(1))
                    .put("connected", readable(status[c.getString(0)])))
            }
        }
        val episodes = JSONArray()
        val metadata = mutableMapOf<String, JSONObject>()
        db.rawQuery(
            """SELECT e.id, e.title, e.series, IFNULL(p.position,0), IFNULL(p.duration,0), IFNULL(p.updated,0), e.uri, e.number, e.path, e.folder, e.key, p.watched
               FROM episodes e LEFT JOIN progress p ON p.id = IFNULL(e.key, e.id)
               ORDER BY e.series COLLATE NOCASE, IFNULL(e.season,0), IFNULL(e.number,1e9), e.path COLLATE NOCASE""",
            null
        ).use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0)
                val series = c.getString(2)
                // A matched PC file knows its series better than the filename does.
                val linked = if (id.startsWith("pc-")) null else timing.getString("title:$id", null)
                val source = first.getOrPut(linked ?: series) { id to Uri.parse(c.getString(6)) }
                val details = metadata.getOrPut(linked ?: series) {
                    val alias = categories.getString("alias:$series", null)
                    JSONObject(linked?.let { categories.getString("meta:$it", null) }
                        ?: categories.getString("meta:$series", null)
                        ?: alias?.let { categories.getString("meta:$it", null) }
                        ?: categories.getString("drive:$series", null) ?: "{}")
                }
                val number = if (c.isNull(7)) null else c.getDouble(7)
                val offset = details.optInt("offset")
                val display = number?.minus(offset)
                val title = if (display != null && linked != null) "Episode " + display.toString().removeSuffix(".0")
                    else if (display != null && offset != 0)
                    "Episode " + display.toString().removeSuffix(".0") + c.getString(1).substringAfter(" - ", "").let {
                        if (it.isEmpty()) "" else " - $it"
                    } else c.getString(1)
                val position = persistedPosition(c.getDouble(3), c.getDouble(4))
                episodes.put(JSONObject().put("art", source.first)
                    .put("pcId", if (id.startsWith("pc-")) id.removePrefix("pc-") else timing.getString("pc:$id", null))
                    .put("pcSeries", if (id.startsWith("pc-")) series else linked)
                    .put("segments", JSONArray(timing.getString("segments:$id", "[]")))
                    .put("folder", c.getString(9)).put("key", c.getString(10))
                    .put("available", c.getString(9) == "pc" || readable(status[c.getString(9)]))
                    .put("filePath", roots[c.getString(9)]?.let { "$it/${c.getString(8)}" })
                    .put("writable", c.getString(9) in writable)
                    .put("number", display).put("name", c.getString(8).substringAfterLast('/'))
                    .put("poster", details.optString("poster").ifBlank { null })
                    .put("displayTitle", details.optString("displayTitle").ifBlank { null })
                    .put("anilist", details.optLong("anilist").takeIf { it > 0 })
                    .put("added", details.optLong("added").takeIf { it > 0 })
                    .put("category", overrides.getString(series, null) ?: details.optString("category", "Uncategorised"))
                    .put("customCategory", overrides.contains(series))
                    .put("id", c.getString(0)).put("title", title).put("series", c.getString(2))
                    .put("watched", if (c.isNull(11)) null else c.getInt(11) != 0).put("changedAt", c.getLong(5))
                    .put("position", position).put("duration", c.getDouble(4)).put("updated", if (position == 0.0 && c.getInt(11) == 0) 0L else c.getLong(5)))
            }
        }
        artwork?.sources = first.values.toMap()
        val order = JSONArray(categories.getString("order", "[]"))
        overrides.all.values.distinct().sortedBy { it.toString() }.forEach { order.put(it) }
        // Progress for streamed episodes can exist before there is a local video.
        val history = JSONObject()
        db.rawQuery("SELECT id,position,duration,updated,watched FROM progress WHERE instr(id,'#')>0 OR id LIKE 'remote-%'", null).use { c ->
            while (c.moveToNext()) history.put(c.getString(0), JSONObject().put("position", c.getDouble(1))
                .put("duration", c.getDouble(2)).put("changedAt", c.getLong(3))
                .put("watched", if (c.isNull(4)) null else c.getInt(4) != 0))
        }
        return JSONObject().put("history", history).put("chosen", JSONObject(overrides.all.toMap())).put("categories", order).put("type", "library").put("version", BuildConfig.VERSION_NAME)
            .put("autoSkip", timing.getBoolean("auto", false)).put("dimAway", categories.getBoolean("dimAway", true)).put("rotate", rotate).put("screenOff", screenOff).put("skip", skip)
            .put("sort", categories.getString("sort", null)).put("flat", JSONArray(categories.getStringSet("flat", null).orEmpty())).put("folders", folders).put("episodes", episodes)
    }

    // Private downloads have no SAF folder. Rescans only touch user-selected trees.
    fun restoreDownloads(items: List<Pair<JSONObject, java.io.File>>) {
        db.beginTransaction()
        try {
            db.delete("episodes", "folder='pc'", null)
            for ((item, file) in items) indexDownload(item, file)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun indexDownload(item: JSONObject, file: java.io.File) {
        val key = "segments:pc-" + item.getString("id")
        if (!timing.contains(key) && item.has("segments")) {
            timing.edit().putString(key, item.getJSONArray("segments").toString()).apply()
        }
        val number = item.optDouble("number")
        val title = if (number.isFinite()) "Episode " + number.toString().removeSuffix(".0")
            else EpisodeName.stem(item.getString("name"))
        db.insertWithOnConflict("episodes", null, ContentValues().apply {
            put("id", "pc-" + item.getString("id"))
            put("folder", "pc")
            if (number.isFinite()) put("number", number)
            put("path", item.getString("name"))
            put("uri", Uri.fromFile(file).toString())
            put("title", title)
            put("series", item.getString("series"))
            put("size", item.optLong("size"))
            if (item.has("seriesId")) put("key", Portable.episodeId(item.getString("seriesId"),
                item, item.getString("name")).also { share("pc-" + item.getString("id"), it) })
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun unindexDownload(id: String) {
        db.delete("episodes", "folder='pc' AND id=?", arrayOf("pc-$id"))
    }

    fun originalTree(id: String): Uri = db.rawQuery(
        "SELECT f.uri FROM folders f JOIN episodes e ON e.folder=f.id WHERE e.id=?", arrayOf(id)
    ).use { c ->
        check(c.moveToFirst())
        Uri.parse(c.getString(0))
    }

    /** Resolve only indexed videos. Never accept paths or URIs from the web layer. */
    fun deleteOriginal(id: String) {
        val tree = originalTree(id)
        val resolver = context.contentResolver
        check(resolver.persistedUriPermissions.any { it.uri == tree && it.isWritePermission })
        val target = uri(id)
        val docId = DocumentsContract.getDocumentId(target)
        check(target == DocumentsContract.buildDocumentUriUsingTree(tree, docId))
        check(docId != DocumentsContract.getTreeDocumentId(tree))
        val columns = arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE)
        resolver.query(target, columns, null, null, null).use { c ->
            check(c != null && c.moveToFirst() && c.count == 1)
            val name = c.getString(0)
            check(EpisodeName.isVideo(name) && c.getString(1) != DocumentsContract.Document.MIME_TYPE_DIR)
            db.rawQuery("SELECT path FROM episodes WHERE id=?", arrayOf(id)).use { row ->
                check(row.moveToFirst() && row.getString(0).substringAfterLast('/') == name)
            }
        }
        check(DocumentsContract.deleteDocument(resolver, target))
        // Overlapping folder grants can expose the same document under several tree URIs.
        db.beginTransaction()
        try {
            for ((_, root) in folders()) {
                val other = Uri.parse(root)
                if (other.authority != tree.authority) continue
                val args = arrayOf(DocumentsContract.buildDocumentUriUsingTree(other, docId).toString())
                db.delete("subtitles", "episode IN (SELECT id FROM episodes WHERE uri=?)", args)
                db.delete("episodes", "uri=?", args)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun uri(id: String): Uri =
        db.rawQuery("SELECT uri FROM episodes WHERE id=?", arrayOf(id)).use { c ->
            if (c.moveToFirst()) Uri.parse(c.getString(0)) else throw IllegalArgumentException("Unknown episode $id")
        }

    /** Copies of one logical episode share progress. Carry over what was saved before it had a key. */
    private fun share(id: String, key: String) = db.execSQL(
        "INSERT OR IGNORE INTO progress SELECT ?, position, duration, updated, watched FROM progress WHERE id=?", arrayOf(key, id))

    private fun progressId(id: String): String =
        db.rawQuery("SELECT IFNULL(key,id) FROM episodes WHERE id=?", arrayOf(id)).use { if (it.moveToFirst()) it.getString(0) else id }

    /** Saved position in seconds, or 0. Returns 0 when the episode was effectively finished. */
    fun resume(id: String): Double =
        db.rawQuery("SELECT position, duration, watched FROM progress WHERE id=?", arrayOf(progressId(id))).use { c ->
            if (!c.moveToFirst()) 0.0 else {
                val pos = c.getDouble(0); val dur = c.getDouble(1)
                if (c.getInt(2) == 1 || dur > 0 && pos >= dur - 5) 0.0 else persistedPosition(pos, dur)
            }
        }

    /** Whether an episode counts as watched. */
    fun watched(id: String): Boolean =
        db.rawQuery("SELECT position, duration, watched FROM progress WHERE id=?", arrayOf(progressId(id))).use { c ->
            c.moveToFirst() && if (c.isNull(2)) OfflineSync.finished(c.getDouble(0), c.getDouble(1)) else c.getInt(2) != 0
        }

    fun save(id: String, position: Double, duration: Double) {
        // The first minute isn't progress. It only replaces what was there before.
        if (persistedPosition(position, duration) == 0.0 &&
            db.rawQuery("SELECT 1 FROM progress WHERE id=?", arrayOf(progressId(id))).use { it.count == 0 }) return
        db.insertWithOnConflict("progress", null, ContentValues().apply {
            put("id", progressId(id)); put("position", persistedPosition(position, duration)); put("duration", duration); put("updated", System.currentTimeMillis())
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /** Sidecar subtitle documents found next to the video during the last scan. */
    fun subtitles(id: String): List<Uri> =
        db.rawQuery("SELECT uri FROM subtitles WHERE episode=? ORDER BY name COLLATE NOCASE", arrayOf(id)).use { c ->
            buildList { while (c.moveToNext()) add(Uri.parse(c.getString(0))) }
        }

    // ---- scanning ----

    private class Found(val path: String, val doc: Tree.Doc, val parent: String, val subs: List<Tree.Doc>,
        val manifest: Portable.Manifest?)

    private fun folders(): List<Pair<String, String>> =
        db.rawQuery("SELECT id, uri FROM folders", null).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(0) to c.getString(1)) }
        }

    private fun rootName(tree: Uri): String? {
        val doc = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        return context.contentResolver.query(doc, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) it.getString(0) else null }
    }

    /** An unfinished download on a drive. [dir] names the folder it is in. */
    internal class Partial(val folder: String, val dir: String, val doc: Tree.Doc)

    // By folder, then by directory. Every start scans, so this needs no storage of its own.
    private val partials = java.util.concurrent.ConcurrentHashMap<String, Map<String, List<Partial>>>()

    internal fun partials(): List<Partial> = partials.values.flatMap { it.values.flatten() }

    private fun partials(folder: String, dir: String, kids: List<Tree.Doc>) =
        kids.filter { !it.dir && Portable.isPartial(it.name) }.map { Partial(folder, dir, it) }

    /** Looks again in one directory, after a download there ended or was removed. */
    internal fun checkPartials(folder: String, tree: Tree, docId: String, name: String) {
        val found = partials(folder, name, tree.children(docId))
        partials.merge(folder, mapOf(docId to found)) { old, new -> old + new }
    }

    /** Deletes only what [partials] lists. */
    internal fun deletePartial(folder: String, docId: String) {
        val (dir, part) = partials[folder].orEmpty().firstNotNullOfOrNull { (dir, list) ->
            list.find { it.doc.id == docId }?.let { dir to it }
        } ?: return
        val tree = tree(folder) ?: error("Folder not found")
        if (tree.find(docId)?.name == part.doc.name) tree.delete(docId)
        checkPartials(folder, tree, dir, part.dir)
    }

    private fun walk(tree: Tree, start: String, rel: String, name: String, each: (dir: String, name: String, kids: List<Tree.Doc>) -> Unit = { _, _, _ -> }): List<Found> {
        val out = ArrayList<Found>()
        val seen = HashSet<String>()
        fun visit(docId: String, rel: String, dirName: String, depth: Int) {
            if (depth > 16 || !seen.add(docId)) return
            val kids = tree.children(docId)
            each(docId, dirName, kids)
            val manifest = tree.manifestText(kids)?.let(Portable::parse)?.also { adopt(tree, it, kids) }
            val subs = kids.filter { !it.dir && EpisodeName.isSubtitle(it.name) }
            for (k in kids) {
                if (k.name.startsWith(".")) continue
                if (k.dir) visit(k.id, "$rel${k.name}/", k.name, depth + 1)
                else if (EpisodeName.isVideo(k.name))
                    out += Found(rel + k.name, k, dirName, subs.filter { EpisodeName.isSidecar(k.name, it.name) }, manifest)
            }
        }
        visit(start, rel, name, 0)
        return out
    }

    /** Keeps a drive's series details locally. Details fetched from the PC still win. */
    private fun adopt(tree: Tree, manifest: Portable.Manifest, kids: List<Tree.Doc>) {
        categories.edit().putString("drive:" + manifest.title, manifest.details().toString()).apply()
        val id = manifest.coverId ?: return
        val cache = posters ?: return
        if (cache.has(id)) return
        val cover = kids.find { !it.dir && it.name == manifest.cover } ?: return
        runCatching { tree.read(cover, Portable.MAX_COVER)?.let { cache.add(id, it) } }
    }

    private fun scanFolder(folderId: String, uri: Uri) {
        val tree = Tree(context, uri)
        val parts = mutableMapOf<String, List<Partial>>()
        val found = walk(tree, tree.root, "", rootName(uri) ?: "") { dir, name, kids ->
            partials(folderId, name, kids).let { if (it.isNotEmpty()) parts[dir] = it }
        }
        // An unplugged drive can list as empty. Only a folder that is still there may drop rows.
        status[folderId] = tree.status()
        if (!readable(status[folderId])) throw java.io.IOException("Folder disconnected during the scan")
        partials[folderId] = parts
        store(folderId, tree, found, true)
    }

    /** Indexes one series folder after a download. */
    fun scanSeries(folderId: String, docId: String, name: String) {
        val tree = tree(folderId) ?: return
        store(folderId, tree, walk(tree, docId, "$name/", name), false)
    }

    private fun store(folderId: String, tree: Tree, found: List<Found>, prune: Boolean) {
        db.beginTransaction()
        try {
            val markers = timing.edit()
            val keep = HashSet<String>()
            for (f in found) {
                val id = hash("$folderId/${f.path}")
                keep += id
                val parsed = EpisodeName.parse(f.doc.name, f.parent)
                val entry = f.manifest?.files?.get(f.doc.name)
                val number = if (entry != null) entry.number else parsed.episode
                if (entry != null) {
                    share(id, entry.id)
                    if (entry.segments.length() > 0 && timing.getString("segments:$id", "[]") == "[]")
                        markers.putString("segments:$id", entry.segments.toString())
                }
                db.insertWithOnConflict("episodes", null, ContentValues().apply {
                    put("id", id); put("folder", folderId); put("path", f.path)
                    put("uri", tree.document(f.doc.id).toString())
                    put("title", if (entry == null) parsed.title else if (number == null) EpisodeName.stem(f.doc.name)
                        else "Episode " + number.toString().removeSuffix(".0"))
                    put("series", f.manifest?.title ?: parsed.series)
                    put("season", if (entry == null) parsed.season else null); put("number", number)
                    put("size", f.doc.size); put("key", entry?.id); put("source", entry?.source)
                }, SQLiteDatabase.CONFLICT_REPLACE)
                db.delete("subtitles", "episode=?", arrayOf(id))
                for (s in f.subs) db.insert("subtitles", null, ContentValues().apply {
                    put("episode", id); put("name", s.name)
                    put("uri", tree.document(s.id).toString())
                })
            }
            markers.apply()
            if (prune) db.rawQuery("SELECT id FROM episodes WHERE folder=?", arrayOf(folderId)).use { c ->
                val gone = buildList { while (c.moveToNext()) c.getString(0).let { if (it !in keep) add(it) } }
                for (id in gone) {
                    db.delete("subtitles", "episode=?", arrayOf(id))
                    db.delete("episodes", "id=?", arrayOf(id))
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    private class Db(private val context: Context) : SQLiteOpenHelper(context, "library.db", null, 4) {
        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE folders (id TEXT PRIMARY KEY, uri TEXT NOT NULL UNIQUE, name TEXT NOT NULL)")
            db.execSQL(
                """CREATE TABLE episodes (id TEXT PRIMARY KEY, folder TEXT NOT NULL, path TEXT NOT NULL, uri TEXT NOT NULL,
                   title TEXT NOT NULL, series TEXT NOT NULL, season INTEGER, number REAL, size INTEGER, key TEXT, source TEXT)"""
            )
            db.execSQL("CREATE INDEX episodes_folder ON episodes(folder)")
            db.execSQL("CREATE TABLE subtitles (episode TEXT NOT NULL, name TEXT NOT NULL, uri TEXT NOT NULL)")
            db.execSQL("CREATE INDEX subtitles_episode ON subtitles(episode)")
            db.execSQL("CREATE TABLE progress (id TEXT PRIMARY KEY, position REAL NOT NULL, duration REAL NOT NULL, updated INTEGER NOT NULL, watched INTEGER)")
        }

        override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) {
            if (old < 2) for (column in listOf("size INTEGER", "key TEXT", "source TEXT")) db.execSQL("ALTER TABLE episodes ADD COLUMN $column")
            if (old < 3) reparse(db)
            if (old < 4) db.execSQL("ALTER TABLE progress ADD COLUMN watched INTEGER")
        }

        /** Seasons used to share one series name. Renames stored rows, including those on unplugged drives. */
        private fun reparse(db: SQLiteDatabase) {
            val drives = context.getSharedPreferences("categories", Context.MODE_PRIVATE)
            val overrides = context.getSharedPreferences("local-categories", Context.MODE_PRIVATE)
            val edit = overrides.edit()
            db.rawQuery("SELECT e.id, e.path, e.series, f.name FROM episodes e JOIN folders f ON f.id=e.folder WHERE e.key IS NULL", null).use { c ->
                while (c.moveToNext()) {
                    val series = c.getString(2)
                    if (drives.contains("drive:$series")) continue // Named by the drive's manifest.
                    val path = c.getString(1)
                    val parent = path.substringBeforeLast('/', "").substringAfterLast('/').ifEmpty { c.getString(3) }
                    val parsed = EpisodeName.parse(path.substringAfterLast('/'), parent)
                    overrides.getString(series, null)?.let { edit.putString(parsed.series, it) }
                    db.update("episodes", ContentValues().apply {
                        put("title", parsed.title); put("series", parsed.series); put("season", parsed.season)
                    }, "id=?", arrayOf(c.getString(0)))
                }
            }
            edit.apply()
        }
    }

    private companion object {
        fun hash(s: String): String =
            MessageDigest.getInstance("SHA-1").digest(s.toByteArray()).take(10).joinToString("") { "%02x".format(it) }
    }
}
