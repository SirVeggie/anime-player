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
class Library(private val context: Context) {
    private val db = Db(context).writableDatabase

    private val categories = context.getSharedPreferences("categories", Context.MODE_PRIVATE)
    private val overrides = context.getSharedPreferences("local-categories", Context.MODE_PRIVATE)

    fun assign(series: String, category: String) {
        val edit = overrides.edit()
        if (category.isBlank()) edit.remove(series) else edit.putString(series, category.trim())
        edit.apply()
    }

    private val timing = context.getSharedPreferences("op-ed", Context.MODE_PRIVATE)

    /** One switch for every series, like the desktop player. */
    fun setAutoSkip(enabled: Boolean) {
        timing.edit().putBoolean("auto", enabled).apply()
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
            if (item.has("id")) byId["pc-" + item.getString("id")] = item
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
        val local = mutableListOf<Pair<String,String>>()
        db.rawQuery("SELECT id,path FROM episodes", null).use { c ->
            while (c.moveToNext()) local.add(c.getString(0) to c.getString(1).substringAfterLast('/'))
        }
        val counts = local.groupingBy { it.second }.eachCount()
        for ((id, name) in local) {
            val item = if (id.startsWith("pc-")) byId[id] else byName[name]?.takeIf { counts[name] == 1 }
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

    /**
     * Rescans every folder. A folder that can't be read (permission lost, storage gone) keeps its old
     * rows; once all folders are done, failures are thrown together as one [ScanException].
     */
    fun scan() {
        val failed = ArrayList<Pair<String, Exception>>()
        for ((id, uri) in folders()) {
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
        val roots = mutableMapOf<String, String>()
        val folders = JSONArray()
        db.rawQuery("SELECT id, name FROM folders ORDER BY name COLLATE NOCASE", null).use { c ->
            while (c.moveToNext()) {
                roots[c.getString(0)] = c.getString(1)
                folders.put(JSONObject().put("id", c.getString(0)).put("name", c.getString(1)))
            }
        }
        val episodes = JSONArray()
        val metadata = mutableMapOf<String, JSONObject>()
        db.rawQuery(
            """SELECT e.id, e.title, e.series, IFNULL(p.position,0), IFNULL(p.duration,0), IFNULL(p.updated,0), e.uri, e.number, e.path, e.folder
               FROM episodes e LEFT JOIN progress p ON p.id = e.id
               ORDER BY e.series COLLATE NOCASE, IFNULL(e.season,0), IFNULL(e.number,1e9), e.path COLLATE NOCASE""",
            null
        ).use { c ->
            while (c.moveToNext()) {
                val source = first.getOrPut(c.getString(2)) { c.getString(0) to Uri.parse(c.getString(6)) }
                val series = c.getString(2)
                val details = metadata.getOrPut(series) {
                    val alias = categories.getString("alias:$series", null)
                    JSONObject(categories.getString("meta:$series", null)
                        ?: alias?.let { categories.getString("meta:$it", null) } ?: "{}")
                }
                val number = if (c.isNull(7)) null else c.getDouble(7)
                val offset = details.optInt("offset")
                val display = number?.minus(offset)
                val title = if (display != null && offset != 0)
                    "Episode " + display.toString().removeSuffix(".0") + c.getString(1).substringAfter(" - ", "").let {
                        if (it.isEmpty()) "" else " - $it"
                    } else c.getString(1)
                val position = persistedPosition(c.getDouble(3), c.getDouble(4))
                val id = c.getString(0)
                episodes.put(JSONObject().put("art", source.first)
                    .put("pcId", if (id.startsWith("pc-")) id.removePrefix("pc-") else timing.getString("pc:$id", null))
                    .put("pcSeries", if (id.startsWith("pc-")) series else timing.getString("title:$id", null))
                    .put("segments", JSONArray(timing.getString("segments:$id", "[]")))
                    .put("filePath", roots[c.getString(9)]?.let { "$it/${c.getString(8)}" })
                    .put("writable", c.getString(9) in writable)
                    .put("number", display).put("name", c.getString(8).substringAfterLast('/'))
                    .put("poster", details.optString("poster").ifBlank { null })
                    .put("category", overrides.getString(series, null) ?: details.optString("category", "Uncategorised"))
                    .put("customCategory", overrides.contains(series))
                    .put("id", c.getString(0)).put("title", title).put("series", c.getString(2))
                    .put("position", position).put("duration", c.getDouble(4)).put("updated", if (position == 0.0) 0L else c.getLong(5)))
            }
        }
        artwork?.sources = first.values.toMap()
        val order = JSONArray(categories.getString("order", "[]"))
        overrides.all.values.distinct().sortedBy { it.toString() }.forEach { order.put(it) }
        return JSONObject().put("categories", order).put("type", "library")
            .put("autoSkip", timing.getBoolean("auto", false)).put("folders", folders).put("episodes", episodes)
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

    /** Saved position in seconds, or 0. Returns 0 when the episode was effectively finished. */
    fun resume(id: String): Double =
        db.rawQuery("SELECT position, duration FROM progress WHERE id=?", arrayOf(id)).use { c ->
            if (!c.moveToFirst()) 0.0 else {
                val pos = c.getDouble(0); val dur = c.getDouble(1)
                if (dur > 0 && pos >= dur - 5) 0.0 else persistedPosition(pos, dur)
            }
        }

    fun save(id: String, position: Double, duration: Double) {
        db.insertWithOnConflict("progress", null, ContentValues().apply {
            put("id", id); put("position", persistedPosition(position, duration)); put("duration", duration); put("updated", System.currentTimeMillis())
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /** Sidecar subtitle documents found next to the video during the last scan. */
    fun subtitles(id: String): List<Uri> =
        db.rawQuery("SELECT uri FROM subtitles WHERE episode=? ORDER BY name COLLATE NOCASE", arrayOf(id)).use { c ->
            buildList { while (c.moveToNext()) add(Uri.parse(c.getString(0))) }
        }

    // ---- scanning ----

    private class Doc(val id: String, val name: String, val dir: Boolean)
    private class Found(val path: String, val docId: String, val name: String, val parent: String, val subs: List<Doc>)

    private fun folders(): List<Pair<String, String>> =
        db.rawQuery("SELECT id, uri FROM folders", null).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(0) to c.getString(1)) }
        }

    private fun rootName(tree: Uri): String? {
        val doc = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        return context.contentResolver.query(doc, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) it.getString(0) else null }
    }

    private fun children(tree: Uri, docId: String): List<Doc> {
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
        val cols = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        val c = context.contentResolver.query(uri, cols, null, null, null) ?: error("Cannot list $uri")
        return c.use {
            buildList {
                while (it.moveToNext()) {
                    val name = it.getString(1) ?: continue
                    add(Doc(it.getString(0), name, it.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR))
                }
            }
        }
    }

    private fun walk(tree: Uri): List<Found> {
        val out = ArrayList<Found>()
        val seen = HashSet<String>()
        fun visit(docId: String, rel: String, dirName: String, depth: Int) {
            if (depth > 16 || !seen.add(docId)) return
            val kids = children(tree, docId)
            val subs = kids.filter { !it.dir && EpisodeName.isSubtitle(it.name) }
            for (k in kids) {
                if (k.name.startsWith(".")) continue
                if (k.dir) visit(k.id, "$rel${k.name}/", k.name, depth + 1)
                else if (EpisodeName.isVideo(k.name))
                    out += Found(rel + k.name, k.id, k.name, dirName, subs.filter { EpisodeName.isSidecar(k.name, it.name) })
            }
        }
        val root = DocumentsContract.getTreeDocumentId(tree)
        visit(root, "", rootName(tree) ?: "", 0)
        return out
    }

    private fun scanFolder(folderId: String, tree: Uri) {
        val found = walk(tree)
        db.beginTransaction()
        try {
            val keep = HashSet<String>()
            for (f in found) {
                val id = hash("$folderId/${f.path}")
                keep += id
                val parsed = EpisodeName.parse(f.name, f.parent)
                db.insertWithOnConflict("episodes", null, ContentValues().apply {
                    put("id", id); put("folder", folderId); put("path", f.path)
                    put("uri", DocumentsContract.buildDocumentUriUsingTree(tree, f.docId).toString())
                    put("title", parsed.title); put("series", parsed.series)
                    put("season", parsed.season); put("number", parsed.episode)
                }, SQLiteDatabase.CONFLICT_REPLACE)
                db.delete("subtitles", "episode=?", arrayOf(id))
                for (s in f.subs) db.insert("subtitles", null, ContentValues().apply {
                    put("episode", id); put("name", s.name)
                    put("uri", DocumentsContract.buildDocumentUriUsingTree(tree, s.id).toString())
                })
            }
            db.rawQuery("SELECT id FROM episodes WHERE folder=?", arrayOf(folderId)).use { c ->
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

    private class Db(context: Context) : SQLiteOpenHelper(context, "library.db", null, 1) {
        override fun onCreate(db: SQLiteDatabase) {
            db.execSQL("CREATE TABLE folders (id TEXT PRIMARY KEY, uri TEXT NOT NULL UNIQUE, name TEXT NOT NULL)")
            db.execSQL(
                """CREATE TABLE episodes (id TEXT PRIMARY KEY, folder TEXT NOT NULL, path TEXT NOT NULL, uri TEXT NOT NULL,
                   title TEXT NOT NULL, series TEXT NOT NULL, season INTEGER, number REAL)"""
            )
            db.execSQL("CREATE INDEX episodes_folder ON episodes(folder)")
            db.execSQL("CREATE TABLE subtitles (episode TEXT NOT NULL, name TEXT NOT NULL, uri TEXT NOT NULL)")
            db.execSQL("CREATE INDEX subtitles_episode ON subtitles(episode)")
            db.execSQL("CREATE TABLE progress (id TEXT PRIMARY KEY, position REAL NOT NULL, duration REAL NOT NULL, updated INTEGER NOT NULL)")
        }

        override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) = Unit
    }

    private companion object {
        fun hash(s: String): String =
            MessageDigest.getInstance("SHA-1").digest(s.toByteArray()).take(10).joinToString("") { "%02x".format(it) }
    }
}
