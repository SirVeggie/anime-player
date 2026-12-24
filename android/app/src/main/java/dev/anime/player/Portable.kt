package dev.anime.player

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.text.Normalizer

/** The on-disk library format. docs/portable-format.md is the contract shared with the PC. */
internal object Portable {
    const val VERSION = 1
    const val MANIFEST = ".series.json"
    const val STAGED = ".series.tmp"
    const val COVER = ".cover.jpg"
    const val MAX_MANIFEST = 2 * 1024 * 1024
    const val MAX_COVER = 4 * 1024 * 1024
    private const val MAX_NAME = 200

    private val illegal = Regex("""[\u0000-\u001f\u007f<>:"/\\|?*]+""")
    private val device = Regex("""(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?""")
    private val poster = Regex("[0-9a-f]{64}")

    fun sha(text: String) = hex(MessageDigest.getInstance("SHA-256").digest(text.toByteArray()))
    fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

    fun same(a: String, b: String) = fold(a) == fold(b)
    private fun fold(s: String) = Normalizer.normalize(s, Normalizer.Form.NFC).lowercase()

    fun folder(title: String) = clean(title, "")

    fun file(name: String): String {
        val dot = name.lastIndexOf('.')
        return if (dot <= 0) clean(name, "") else clean(name.substring(0, dot), name.substring(dot))
    }

    private fun clean(stem: String, extension: String): String {
        fun safe(s: String) = illegal.replace(Normalizer.normalize(s, Normalizer.Form.NFC), "_")
        val end = safe(extension).trimEnd('.', ' ')
        var s = limit(safe(stem).trim().trimStart('.', ' '), MAX_NAME - end.toByteArray().size)
        s = s.trimEnd('.', ' ').ifEmpty { "Untitled" } + end
        return if (device.matches(s)) "_$s" else s
    }

    private fun limit(s: String, bytes: Int): String {
        var used = 0
        var i = 0
        while (i < s.length) {
            val point = s.codePointAt(i)
            used += String(Character.toChars(point)).toByteArray().size
            if (used > bytes) return s.substring(0, i)
            i += Character.charCount(point)
        }
        return s
    }

    fun taken(folder: String, seriesId: String) = "$folder (${sha(seriesId).take(6)})"

    fun otherRelease(file: String, source: String): String {
        val dot = file.lastIndexOf('.').let { if (it <= 0) file.length else it }
        return file.substring(0, dot) + " [${sha(source).take(6)}]" + file.substring(dot)
    }

    private val part = Regex("\\.[0-9a-f]{16}\\.part")
    fun isPartial(name: String) = part.matches(name)
    fun partial(source: String) = ".${sha(source).take(16)}.part"

    fun episodeId(seriesId: String, number: Double?, name: String) = "$seriesId#" +
        (number?.toBigDecimal()?.stripTrailingZeros()?.toPlainString() ?: ("~" + EpisodeName.stem(name)))

    /** The PC names the episode itself, since only it knows whether a number is unique in the series. */
    fun episodeId(seriesId: String, item: JSONObject, name: String): String =
        item.optString("episodeId").takeIf { it.startsWith("$seriesId#") && it.length <= 500 }
            ?: episodeId(seriesId, item.optDouble("number").takeIf { it.isFinite() }, name)

    class Entry(val id: String, val number: Double?, val source: String?, val duration: Double, val segments: JSONArray)
    class Manifest(val json: JSONObject, val seriesId: String, val title: String, val files: Map<String, Entry>) {
        val cover = json.optString("cover").takeIf { it.startsWith(".cover") && !it.contains('/') }
        val coverId = json.optString("coverId").takeIf { poster.matches(it) }
        /** Series details in the shape of the PC catalog. */
        fun details() = JSONObject().put("series", title).put("offset", json.optInt("episodeOffset"))
            .put("category", json.optString("category").trim().take(60).ifEmpty { null }).put("poster", coverId)
    }

    /** Null for anything this version can't trust. The caller then scans by filename. */
    fun parse(text: String): Manifest? = runCatching {
        val json = JSONObject(text)
        if (json.getInt("version") !in 1..VERSION) return null
        val id = json.getString("seriesId").also { require(it.length in 1..200) }
        val title = json.getString("title").trim().also { require(it.length in 1..500) }
        val files = HashMap<String, Entry>()
        val list = json.optJSONArray("episodes") ?: JSONArray()
        for (i in 0 until list.length()) {
            val item = list.optJSONObject(i) ?: continue
            val name = item.optString("file")
            if (name.isEmpty() || name.contains('/') || name.contains('\\')) continue
            val number = item.optDouble("number").takeIf { it.isFinite() }
            files[name] = Entry(episodeId(id, item, name), number,
                item.optString("source").takeIf { it.length in 1..100 },
                item.optDouble("duration").takeIf { it.isFinite() && it > 0 } ?: 0.0,
                segments(item.optJSONArray("segments")))
        }
        Manifest(json, id, title, files)
    }.getOrNull()

    private fun segments(list: JSONArray?): JSONArray {
        val out = JSONArray()
        for (i in 0 until minOf(list?.length() ?: 0, 20)) {
            val s = list!!.optJSONObject(i) ?: continue
            val start = s.optDouble("start")
            val end = s.optDouble("end")
            if (s.optString("kind") in setOf("op", "ed") && start >= 0 && end > start && end.isFinite())
                out.put(JSONObject().put("kind", s.getString("kind")).put("start", start).put("end", end))
        }
        return out
    }

    /** Adds one finished episode, keeping other entries and unknown fields. [item] and [series] come from the PC catalog. */
    fun merge(current: JSONObject?, series: JSONObject, item: JSONObject, file: String, sha: String?): JSONObject {
        val out = JSONObject((current ?: JSONObject()).toString())
        val id = series.getString("id")
        out.put("version", VERSION).put("seriesId", id).put("title", series.getString("series"))
            .put("episodeOffset", series.optInt("offset"))
        for ((from, to) in listOf("category" to "category", "anilist" to "anilistId"))
            if (!series.isNull(from)) out.put(to, series.get(from))
        val number = item.optDouble("number").takeIf { it.isFinite() }
        val old = out.optJSONArray("episodes") ?: JSONArray()
        val list = JSONArray()
        var entry = JSONObject()
        for (i in 0 until old.length()) {
            val e = old.optJSONObject(i)
            if (e != null && e.optString("file") == file) entry = e else list.put(old.get(i))
        }
        entry.put("episodeId", episodeId(id, item, item.getString("name"))).put("file", file).put("number", number)
            .put("size", item.getLong("size")).put("source", item.getString("id"))
        if (sha != null) entry.put("sha256", sha)
        if (item.optDouble("duration") > 0) entry.put("duration", item.getDouble("duration"))
        item.optJSONArray("segments")?.let { entry.put("segments", it) }
        return out.put("episodes", list.put(entry))
    }
}
