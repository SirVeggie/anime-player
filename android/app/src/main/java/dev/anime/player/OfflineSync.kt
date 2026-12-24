package dev.anime.player

import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import org.json.JSONObject

/** Only exchange entries for the selected portable library. Keep other devices' entries intact. */
internal class OfflineSync(
    private val db: SQLiteDatabase,
    private val overrides: SharedPreferences,
    private val clocks: SharedPreferences
) {
    fun sync(tree: Tree, folder: String): Int {
        check(tree.status() == Tree.Status.READY) { "Reconnect the folder and allow writing." }
        val keys = mutableMapOf<String, String>()
        db.rawQuery("SELECT key,series FROM episodes WHERE folder=? AND key IS NOT NULL", arrayOf(folder)).use {
            while (it.moveToNext()) keys[it.getString(0)] = it.getString(1)
        }
        check(keys.isNotEmpty()) { "No portable episodes found. Scan the exported folder first." }
        val kids = tree.children(tree.root)
        val doc = kids.find { it.name == FILE } ?: kids.find { it.name == STAGE }
        val data = if (doc == null) JSONObject().put("version", 1).put("episodes", JSONObject()).put("categories", JSONObject())
            else JSONObject(checkNotNull(tree.read(doc, LIMIT)) { "Drive progress exceeds 16 MiB." }.decodeToString())
        check(data.getInt("version") == 1) { "Unsupported drive progress version." }
        val episodes = data.getJSONObject("episodes")
        val categories = data.getJSONObject("categories")
        val categoryEdit = overrides.edit()
        val clockEdit = clocks.edit()
        db.beginTransaction()
        try {
            for (key in keys.keys) {
                val remote = if (episodes.has(key)) episodes.getJSONObject(key) else null
                val local = progress(key)
                if (remote != null) validate(remote)
                if (remote != null && remote.getLong("updated") > (local?.getLong("updated") ?: 0L)) {
                    db.execSQL("INSERT OR REPLACE INTO progress(id,position,duration,updated,watched) VALUES(?,?,?,?,?)",
                        arrayOf<Any>(key, remote.getDouble("position"), remote.getDouble("duration"), remote.getLong("updated"),
                            if (remote.getBoolean("watched")) 1 else 0))
                } else if (local != null) episodes.put(key, local)
            }
            for ((id, title) in keys.entries.associate { it.key.substringBefore('#') to it.value }) {
                val name = overrides.getString(title, null)
                val stamp = clocks.getLong(title, if (name == null) -1 else 1)
                val other = if (categories.has(id)) categories.getJSONObject(id) else null
                if (other != null) {
                    require(other.getLong("updated") in 0..MAX_TIME && other.getString("name").isNotBlank() &&
                        other.getString("name").toByteArray().size <= 1000)
                }
                if (other != null && other.getLong("updated") > stamp) {
                    categoryEdit.putString(title, other.getString("name"))
                    clockEdit.putLong(title, other.getLong("updated"))
                } else if (name != null) categories.put(id, JSONObject().put("updated", stamp).put("name", name))
            }
            val bytes = data.toString().toByteArray()
            check(bytes.size <= LIMIT) { "Drive progress exceeds 16 MiB." }
            tree.replace(tree.root, FILE, STAGE, bytes)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        categoryEdit.apply()
        clockEdit.apply()
        return keys.size
    }

    private fun progress(key: String): JSONObject? =
        db.rawQuery("SELECT position,duration,updated,watched FROM progress WHERE id=?", arrayOf(key)).use {
            if (!it.moveToFirst()) return null
            val pos = it.getDouble(0)
            val dur = maxOf(pos, it.getDouble(1))
            val watched = if (it.isNull(3)) finished(pos, dur) else it.getInt(3) != 0
            JSONObject().put("position", pos).put("duration", dur).put("updated", it.getLong(2)).put("watched", watched)
        }

    companion object {
        const val FILE = ".kinokoi-progress.json"
        const val STAGE = ".kinokoi-progress.tmp"
        const val LIMIT = 16 * 1024 * 1024
        const val MAX_TIME = 253402300799999L
        fun finished(pos: Double, dur: Double) = dur > 0 && (pos / dur > 0.97 || dur - pos < minOf(90.0, dur * 0.1))
        fun validate(p: JSONObject) {
            require(p.getLong("updated") in 1..MAX_TIME && p.getDouble("position") in 0.0..p.getDouble("duration"))
            p.getBoolean("watched")
        }
    }
}
