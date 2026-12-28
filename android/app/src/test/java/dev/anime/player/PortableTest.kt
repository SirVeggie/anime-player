package dev.anime.player

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver
import java.io.File
import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Behaves like Android's external storage provider over a real folder. Ids are "ABCD-1234:relative/path". */
private class FakeDrive(val dir: File) : ContentProvider() {
    var connected = true
    val prefix = "ABCD-1234:"
    val tree: Uri = DocumentsContract.buildTreeDocumentUri("test.drive", prefix + "Anime")
    private fun file(id: String) = File(dir, id.removePrefix(prefix))
    private fun id(f: File) = prefix + f.relativeTo(dir).path
    override fun onCreate() = true
    override fun getType(uri: Uri) = null
    override fun insert(uri: Uri, values: ContentValues?) = error("Unexpected")
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<out String>?) = error("Unexpected")
    override fun delete(uri: Uri, s: String?, a: Array<out String>?) = error("Unexpected")
    override fun query(uri: Uri, projection: Array<out String>?, s: String?, a: Array<out String>?, o: String?): MatrixCursor? {
        val target = file(DocumentsContract.getDocumentId(uri))
        val children = uri.lastPathSegment == "children"
        if (!connected || !target.exists()) return if (children) MatrixCursor(projection!!) else null
        return MatrixCursor(projection!!).apply {
            for (f in if (children) target.listFiles()!!.toList() else listOf(target)) addRow(projection.map {
                when (it) {
                    Document.COLUMN_DOCUMENT_ID -> id(f)
                    Document.COLUMN_DISPLAY_NAME -> f.name
                    Document.COLUMN_MIME_TYPE -> if (f.isDirectory) Document.MIME_TYPE_DIR else "application/octet-stream"
                    else -> f.length()
                }
            })
        }
    }
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        if (!connected) throw IOException("gone").let { IllegalArgumentException(it) }
        val uri = extras!!.getParcelable("uri", Uri::class.java)!!
        val target = file(DocumentsContract.getDocumentId(uri))
        val name = extras.getString(Document.COLUMN_DISPLAY_NAME)
        val result = when (method) {
            "android:createDocument" -> File(target, name!!).also {
                check(!it.exists())
                if (extras.getString(Document.COLUMN_MIME_TYPE) == Document.MIME_TYPE_DIR) check(it.mkdir()) else check(it.createNewFile())
            }
            "android:renameDocument" -> File(target.parentFile, name!!).also { check(!it.exists() && target.renameTo(it)) }
            "android:deleteDocument" -> { check(target.delete()); return Bundle() }
            else -> error(method)
        }
        return Bundle().apply { putParcelable("uri", DocumentsContract.buildDocumentUriUsingTree(uri, id(result))) }
    }
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        check(connected)
        return ParcelFileDescriptor.open(file(DocumentsContract.getDocumentId(uri)), ParcelFileDescriptor.parseMode(mode))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class PortableTest {
    private val context = RuntimeEnvironment.getApplication()
    private val spec = File("../../docs/portable-format")
    private val anime = File(context.filesDir, "drive/Anime").apply { mkdirs() }
    private val drive = FakeDrive(anime.parentFile!!)
    private val library = Library(context)
    private val events = LinkedBlockingQueue<JSONObject>()
    private val data = ByteArray(CHUNK + 5) { (it % 251).toByte() }
    private val item = JSONObject("""{"id":"49-${"a".repeat(64)}","series":"Show: Two","seriesId":"lib:7","number":49,
        "name":"Show - 49.mkv","size":${data.size},"duration":1440,"segments":[{"kind":"op","start":5,"end":95}]}""")
    private var failAt = -1L
    private var requests = 0
    private lateinit var downloads: Downloads

    @Before fun setUp() {
        drive.attachInfo(context, android.content.pm.ProviderInfo().apply { authority = "test.drive" })
        ShadowContentResolver.registerProviderInternal("test.drive", drive)
        context.contentResolver.takePersistableUriPermission(drive.tree,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        downloads = Downloads(context, PcLink(PairingStore(context.noBackupFilesDir)), { events.add(it) }, {}, {}, { _, _ -> }, { library }, { _, _ -> byteArrayOf(1, 2) },
            { folder, doc, name -> library.scanSeries(folder, doc, name) }) { path, size ->
            if (path == "/pc/browse") JSONObject().put("files", JSONArray().put(item)).put("categories", JSONArray())
                .put("series", JSONArray().put(JSONObject("""{"id":"lib:7","series":"Show: Two","offset":48,"category":"Ongoing","poster":"${"b".repeat(64)}"}""")))
                .toString().toByteArray()
            else {
                requests++
                val offset = path.substringAfterLast('/').toLong()
                if (offset == failAt) error("PC stopped")
                data.copyOfRange(offset.toInt(), offset.toInt() + size!!)
            }
        }
    }
    @After fun tearDown() { downloads.close(); library.close() }

    private fun episodes() = library.snapshot().getJSONArray("episodes").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
    private fun event(match: (JSONObject) -> Boolean): JSONObject {
        while (true) (events.poll(20, TimeUnit.SECONDS) ?: error("No event")).let { if (match(it)) return it }
    }
    /** Runs one queued download to its final message. */
    private fun download(folder: String): String {
        downloads.handle(JSONObject().put("action", "pc"))
        event { it.has("catalog") }
        downloads.handle(JSONObject().put("action", "download").put("location", folder)
            .put("ids", JSONArray().put(item.getString("id"))))
        return event { it.optString("message").isNotEmpty() && !it.has("active") }.getString("message")
    }

    @Test fun syncProgressAcrossDriveAndKeepNewerReset() {
        val folder = library.add(drive.tree)
        download(folder)
        val ep = episodes().single()
        library.save(ep.getString("id"), 422.0, 1440.0)
        library.assign(ep.getString("series"), "Watching")
        assertEquals(1, library.syncProgress(folder))
        val file = File(anime, OfflineSync.FILE)
        val data = JSONObject(file.readText())
        val state = data.getJSONObject("episodes").getJSONObject(ep.getString("key"))
        assertEquals(422.0, state.getDouble("position"), 0.01)
        val stamp = state.getLong("updated") + 5000
        state.put("updated", stamp).put("position", 0)
        data.getJSONObject("categories").getJSONObject("lib:7").put("updated", stamp).put("name", "Later")
        file.writeText(data.toString())
        library.syncProgress(folder)
        assertEquals(0.0, library.resume(ep.getString("id")), 0.01)
        assertEquals("Later", episodes().single().getString("category"))
        library.syncProgress(folder)
        assertEquals(stamp, episodes().single().getLong("changedAt"))
        file.writeText("broken")
        assertTrue(runCatching { library.syncProgress(folder) }.isFailure)
        assertEquals("broken", file.readText())
    }

    /** A PC that keeps the newest of everything, as in docs/phone-link.md. */
    private class FakePc(val catalog: JSONObject) {
        val state = JSONObject("""{"library":"lib","episodes":{},"categories":{}}""")
        val sent = mutableListOf<JSONObject>()
        var unknown = setOf<String>()
        var full = 0
        var old = false
        fun answer(request: Request, cancel: Cancel): Reply {
            cancel.check()
            fun reply(code: Int, body: String = "") = Reply(Head(code, emptyMap(), true), body.toByteArray())
            val now = state.toString()
            if (old) return reply(404)
            if (!request.post) return if (request.path.endsWith("/" + sha256(now.toByteArray()).take(16))) reply(204) else reply(200, now).also { full++ }
            assertEquals("sync", request.headers["X-Anime-Action"])
            val body = JSONObject(String(request.body)).also { sent += it }
            val answer = JSONObject("""{"episodes":{},"categories":{}}""")
            for (group in listOf("episodes", "categories")) for (id in body.getJSONObject(group).keys()) {
                if (id in unknown) continue
                val mine = state.getJSONObject(group)
                val theirs = body.getJSONObject(group).getJSONObject(id)
                if (theirs.getLong("updated") > (mine.optJSONObject(id)?.getLong("updated") ?: 0)) mine.put(id, theirs)
                answer.getJSONObject(group).put(id, mine.getJSONObject(id))
            }
            return reply(200, answer.toString())
        }
        fun play(id: String, updated: Long, position: Int, watched: Boolean = false) = state.getJSONObject("episodes")
            .put(id, JSONObject().put("updated", updated).put("position", position).put("duration", 1440).put("watched", watched))
        fun category(updated: Long, name: String) = state.getJSONObject("categories").put("lib:7", JSONObject().put("updated", updated).put("name", name))
    }

    private fun catalog() = JSONObject().put("categories", JSONArray(listOf("Ongoing", "Later")))
        .put("series", JSONArray().put(JSONObject("""{"id":"lib:7","series":"Show: Two","category":"Ongoing"}""")))
        .put("files", JSONArray().put(JSONObject(item.toString()).put("episodeId", "lib:7#49")))

    private fun sync(pc: FakePc, reports: MutableList<String> = mutableListOf()) = NetworkSync(pc::answer,
        { library.network.exchange(it, pc.catalog) }, { sent, answer -> library.network.accept(sent, answer, pc.catalog) }, { reports += it })

    @Test fun networkSyncGoesBothWaysAndTheNewestWins() {
        // Copied by hand, so only its name links it to the PC.
        File(anime, "Copied").mkdirs()
        File(anime, "Copied/Show - 49.mkv").writeBytes(data)
        library.add(drive.tree)
        val pc = FakePc(catalog())
        library.updateCategories(pc.catalog)
        val reports = mutableListOf<String>()
        val sync = sync(pc, reports)
        val id = episodes().single().getString("id")
        val now = System.currentTimeMillis()

        // From the PC, also for an episode that has no file here.
        pc.play("lib:7#49", now - 9000, 300)
        pc.play("lib:7#50", now - 9000, 1440, watched = true)
        pc.category(now - 9000, "Later")
        sync.run()
        assertEquals(300.0, library.resume(id), 0.01)
        assertTrue(library.watched("lib:7#50"))
        assertEquals("Later", episodes().single().getString("category"))
        assertEquals("Later", library.snapshot().getJSONObject("chosen").getString("Show: Two"))
        assertTrue("nothing to send back", pc.sent.isEmpty())
        sync.run()
        assertEquals("unchanged state isn't loaded again", 1, pc.full)

        // To the PC.
        library.save(id, 700.0, 1440.0)
        library.assign(episodes().single().getString("series"), "Ongoing")
        sync.run()
        val there = pc.state.getJSONObject("episodes").getJSONObject("lib:7#49")
        assertEquals(700.0, there.getDouble("position"), 0.01)
        assertFalse(there.getBoolean("watched"))
        assertEquals("Ongoing", pc.state.getJSONObject("categories").getJSONObject("lib:7").getString("name"))
        assertEquals(1, pc.sent.size)
        sync.run()
        assertEquals("sent once", 1, pc.sent.size)

        // A reset on the PC comes back.
        pc.play("lib:7#49", System.currentTimeMillis() + 1000, 0)
        sync.run()
        assertEquals(0.0, library.resume(id), 0.01)
        assertEquals(setOf("ok"), reports.toSet())
        pc.old = true
        sync.run()
        assertEquals("old", reports.last())
        sync.close()
        assertTrue("stopped", runCatching { sync.run() }.isFailure)
    }

    @Test fun networkSyncLeavesOthersAloneAndKeepsWhatChangedMeanwhile() {
        val pc = FakePc(catalog())
        val sync = sync(pc)
        // Another library, an episode the PC no longer has, and one that was only opened.
        library.save("other:1#1", 700.0, 1440.0)
        library.save("lib:7#48", 700.0, 1440.0)
        library.save("lib:7#47", 5.0, 1440.0)
        library.assign("Show: Two", "Uncategorised")
        pc.unknown = setOf("lib:7#48")
        sync.run()
        assertEquals(setOf("lib:7#48"), pc.sent.single().getJSONObject("episodes").keys().asSequence().toSet())
        assertEquals("not a category to create", 0, pc.sent.single().getJSONObject("categories").length())
        sync.run()
        assertEquals("not tried every time", 1, pc.sent.size)

        // Many changes go in several requests.
        for (n in 100..799) library.save("lib:7#$n", 700.0, 1440.0)
        pc.sent.clear()
        sync.run()
        assertEquals(700, pc.sent.sumOf { it.getJSONObject("episodes").length() - (if (it.getJSONObject("episodes").has("lib:7#48")) 1 else 0) })
        assertTrue(pc.sent.size == 3 && pc.sent.all { it.toString().length < 200_000 })

        // The PC's answer never replaces something newer.
        library.save("lib:7#49", 100.0, 1440.0)
        val mine = library.network.exchange(JSONObject(pc.state.toString()), pc.catalog)
        val stamp = mine.episodes.getValue("lib:7#49").getLong("updated")
        val answer = JSONObject().put("categories", JSONObject()).put("episodes", JSONObject().put("lib:7#49",
            JSONObject().put("updated", stamp - 5).put("position", 900).put("duration", 1440).put("watched", false)))
        while (System.currentTimeMillis() <= stamp) Thread.sleep(1)
        library.save("lib:7#49", 400.0, 1440.0)
        library.network.accept(mine, answer, pc.catalog)
        assertEquals(400.0, library.resume("lib:7#49"), 0.01)
        sync.close()
    }

    @Test fun promoteOnlyOriginalChunksToDrive() {
        val id = item.getString("id")
        val store = Streaming.get(context)
        store.cache.get(Piece(id,0,0),Cancel()) { data.copyOf(CHUNK) }
        store.cache.get(Piece(id,480,1),Cancel()) { "wrong".toByteArray() }
        val folder = library.add(drive.tree)
        assertEquals("Saved to Library", download(folder))
        assertEquals(1,requests)
        assertArrayEquals(data,anime.walk().first { it.name.endsWith(".mkv") }.readBytes())
        assertFalse(store.cache.has(Piece(id,0,0)))
        assertTrue(store.cache.has(Piece(id,480,1)))
    }

    @Test fun fullyCachedDownloadMakesNoEpisodeRequests() {
        downloads.restore()
        event { it.optString("type") == "storage" }
        val id = item.getString("id")
        val store = Streaming.get(context)
        store.cache.get(Piece(id,0,0),Cancel()) { data.copyOf(CHUNK) }
        store.cache.get(Piece(id,0,1),Cancel()) { data.copyOfRange(CHUNK,data.size) }
        failAt = 0
        store.open(id)
        assertEquals("Saved to Library", download("app"))
        assertFalse(store.cache.has(Piece(id,0,0)))
        val player = StreamMedia(store,PcLink(PairingStore(context.noBackupFilesDir)),item,0)
        assertArrayEquals(data.copyOfRange(CHUNK,data.size),player.read(1,Cancel()))
        store.close(id)
        assertFalse(store.completed.containsKey(id))
        assertEquals(0,requests)
        assertArrayEquals(data,File(context.filesDir,"episodes/$id").readBytes())
    }

    @Test fun handCopiedSeasonsMatchThePc() {
        File(anime, "Copied").mkdirs()
        for (name in listOf("Show - 01.mkv", "Show S2 - 26.mkv", "Show S2 - 27.mkv")) File(anime, "Copied/$name").writeBytes(data)
        library.add(drive.tree)
        fun shown(l: Library) = l.snapshot().getJSONArray("episodes").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
            .associate { it.getString("name") to listOf(it.getString("series"), it.getString("title"), it.optString("category")) }
        assertEquals(listOf("Show S2", "Episode 26", "Uncategorised"), shown(library)["Show S2 - 26.mkv"])

        // Rows stored by 0.6.3 gave both seasons one name.
        library.close()
        android.database.sqlite.SQLiteDatabase.openDatabase(context.getDatabasePath("library.db").path, null, 0).use {
            it.execSQL("UPDATE episodes SET series='Show', title='S2E'||CAST(number AS INTEGER) WHERE season=2")
            it.execSQL("DROP TABLE progress")
            it.execSQL("CREATE TABLE progress(id TEXT PRIMARY KEY, position REAL NOT NULL, duration REAL NOT NULL, updated INTEGER NOT NULL)")
            it.version = 2
        }
        val upgraded = Library(context)
        assertEquals(listOf("Show S2", "Episode 26", "Uncategorised"), shown(upgraded)["Show S2 - 26.mkv"])
        upgraded.updateCategories(JSONObject("""{"categories":[],"series":[{"series":"Show","offset":0,"category":"Archive"},
            {"series":"Show S2","offset":25,"category":"Ongoing"}],"files":[{"id":"1","series":"Show","name":"Show - 01.mkv","number":1},
            {"id":"2","series":"Show S2","name":"Show S2 - 26.mkv","number":26}]}"""))
        val rows = shown(upgraded)
        upgraded.close()
        assertEquals(listOf("Show", "Episode 1", "Archive"), rows["Show - 01.mkv"])
        assertEquals(listOf("Show S2", "Episode 1", "Ongoing"), rows["Show S2 - 26.mkv"])
        // The PC no longer has this one, as after a move.
        assertEquals(listOf("Show S2", "Episode 2", "Ongoing"), rows["Show S2 - 27.mkv"])
    }

    @Test fun namesMatchTheSharedCases() {
        val cases = JSONObject(File(spec, "cases.json").readText())
        fun pairs(key: String, run: (String) -> String) = cases.getJSONArray(key).let { a ->
            for (i in 0 until a.length()) assertEquals(a.getJSONArray(i).getString(1), run(a.getJSONArray(i).getString(0)))
        }
        pairs("folder", Portable::folder)
        pairs("file", Portable::file)
        val s = cases.getJSONObject("suffix")
        assertEquals(s.getJSONArray("folder").getString(1), Portable.taken(s.getJSONArray("folder").getString(0), s.getString("seriesId")))
        assertEquals(s.getJSONArray("file").getString(1), Portable.otherRelease(s.getJSONArray("file").getString(0), s.getString("source")))
        val ids = cases.getJSONArray("episodeId")
        for (i in 0 until ids.length()) ids.getJSONArray(i).let {
            assertEquals(it.getString(2), Portable.episodeId(s.getString("seriesId"), it.optDouble(0).takeIf { n -> n.isFinite() }, it.getString(1)))
        }
    }

    @Test fun manifestIsUntrusted() {
        val example = JSONObject(File(spec, "example.series.json").readText())
        val good = Portable.parse(example.toString())!!
        assertEquals(2, good.files.values.single().segments.length())
        assertEquals(48, good.details().getInt("offset"))
        example.getJSONArray("episodes").put(JSONObject().put("file", "../secret.mkv")).getJSONObject(0)
            .put("segments", JSONArray("""[{"kind":"op","start":9,"end":3},{"kind":"x","start":1,"end":2}]"""))
        example.put("cover", "../x.jpg").put("coverId", "../x")
        Portable.parse(example.toString())!!.let {
            assertEquals(0, it.files.values.single().segments.length())
            assertNull(it.cover)
            assertNull(it.coverId)
        }
        assertNull(Portable.parse(example.put("version", 2).toString()))
        assertNull(Portable.parse("{"))
    }

    @Test fun mergeKeepsWhatItDoesNotKnow() {
        val old = JSONObject("""{"version":1,"future":true,"episodes":[{"file":"Show - 49.mkv","note":"x","sha256":"old"},{"file":"b.mkv"}]}""")
        val out = Portable.merge(old, JSONObject("""{"id":"lib:7","series":"Show"}"""), item, "Show - 49.mkv", null)
        assertTrue(out.getBoolean("future"))
        assertEquals(2, out.getJSONArray("episodes").length())
        assertEquals("b.mkv", out.getJSONArray("episodes").getJSONObject(0).getString("file"))
        assertEquals("x", out.getJSONArray("episodes").getJSONObject(1).getString("note"))
        assertEquals("old", out.getJSONArray("episodes").getJSONObject(1).getString("sha256"))
    }

    @Test fun moveVerifiesCopiesOfflineAndKeepsOriginalOnConflict() {
        val authority = "com.android.externalstorage.documents"
        val external = FakeDrive(anime.parentFile!!)
        external.attachInfo(context, android.content.pm.ProviderInfo().apply { this.authority = authority })
        ShadowContentResolver.registerProviderInternal(authority, external)
        org.robolectric.Shadows.shadowOf(context).declareComponentUnbindable(
            android.content.ComponentName(context, DriveService::class.java))
        val tree = drive.tree.buildUpon().authority(authority).build()
        context.contentResolver.takePersistableUriPermission(tree,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        val folder = library.add(tree)
        assertEquals("Saved to Library", download("app"))
        val id = item.getString("id")
        val local = File(context.filesDir, "episodes/$id")
        library.indexDownload(item, local)
        library.save("pc-$id", 422.0, 1440.0)
        val dest = File(anime, "Show_ Two/Show - 49.mkv")
        dest.parentFile!!.mkdirs()
        dest.writeBytes(ByteArray(data.size))
        requests = 0
        fun move(): String {
            downloads.handle(JSONObject().put("action", "moveDownloads").put("location", folder)
                .put("ids", JSONArray().put(id)))
            return event { it.optString("message").isNotEmpty() && !it.has("active") }.getString("message")
        }
        val conflict = move()
        assertTrue(conflict, conflict.contains("Original kept"))
        assertArrayEquals(data, local.readBytes())
        assertTrue(dest.delete())
        external.connected = false
        assertTrue(move().contains("not connected"))
        assertTrue(local.exists())
        external.connected = true
        assertEquals("Moved to drive", move())
        assertFalse(local.exists())
        assertFalse(File(local.path + ".json").exists())
        assertArrayEquals(data, dest.readBytes())
        library.unindexDownload(id)
        assertEquals(422.0, library.resume(episodes().single().getString("id")), 0.01)
        assertEquals("lib:7#49", episodes().single().getString("key"))
        assertEquals(0, requests)
    }

    @Test fun downloadsResumeOntoTheDriveAndReadBackOffline() {
        val folder = library.add(drive.tree)
        failAt = CHUNK.toLong()
        assertEquals("PC stopped", download(folder))
        val dir = File(anime, "Show_ Two")
        assertEquals(CHUNK.toLong(), dir.listFiles()!!.single().length())
        library.scan()
        assertTrue("A partial is not an episode", episodes().isEmpty())

        failAt = -1
        requests = 0
        assertEquals("Saved to Library", download(folder))
        assertEquals(1, requests)
        assertArrayEquals(data, File(dir, "Show - 49.mkv").readBytes())
        assertEquals(setOf(".series.json", ".cover.jpg", "Show - 49.mkv"), dir.list()!!.toSet())
        val entry = JSONObject(File(dir, ".series.json").readText()).getJSONArray("episodes").getJSONObject(0)
        assertEquals(Portable.hex(java.security.MessageDigest.getInstance("SHA-256").digest(data)), entry.getString("sha256"))

        // A second device has never seen the PC. Only the drive's own files describe the series.
        for (name in listOf("categories", "op-ed")) context.getSharedPreferences(name, 0).edit().clear().commit()
        library.scan()
        val ep = episodes().single()
        assertEquals("Show: Two", ep.getString("series"))
        assertEquals("Episode 1", ep.getString("title"))
        assertEquals("Ongoing", ep.getString("category"))
        assertEquals(95, ep.getJSONArray("segments").getJSONObject(0).getInt("end"))
        assertEquals("lib:7#49", ep.getString("key"))

        // Same video again copies nothing, even after the user renames the folder.
        assertTrue(dir.renameTo(File(anime, "Renamed")))
        requests = 0
        assertEquals("Saved to Library", download(folder))
        assertEquals(0, requests)
        assertEquals(listOf("Renamed"), anime.list()!!.toList())
    }

    @Test fun unfinishedDownloadsAreFoundAfterARestart() {
        val folder = library.add(drive.tree)
        failAt = CHUNK.toLong()
        download(folder)
        fun partials() = event { it.optString("type") == "storage" }.getJSONArray("partials").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
        assertEquals("listed right after it stopped", item.getString("id"), partials().single().getJSONObject("item").getString("id"))
        // A user's own hidden file and another PC's partial, which can't be resumed here.
        val dir = File(anime, "Show_ Two")
        File(dir, ".notes.part").writeText("mine")
        File(dir, ".${"0".repeat(16)}.part").writeText("old")

        val fresh = Library(context)
        val restarted = Downloads(context, PcLink(PairingStore(context.noBackupFilesDir)), { events.add(it) }, {}, {}, { _, _ -> }, { fresh }, { _, _ -> null },
            { _, _, _ -> }) { _, _ -> throw IOException("away") }
        fresh.scan()
        events.clear()
        restarted.restore()
        val found = partials()
        assertEquals(2, found.size)
        val known = found.single { it.has("item") }
        assertEquals(folder, known.getString("location"))
        assertEquals(CHUNK.toLong(), known.getLong("bytes"))
        assertEquals("Show_ Two", known.getString("folder"))

        fun remove(doc: String): List<JSONObject> {
            events.clear()
            restarted.handle(JSONObject().put("action", "removePartial").put("location", folder).put("doc", doc))
            return partials()
        }
        assertEquals("only what is listed", 2, remove(drive.prefix + "Anime/Show_ Two/.notes.part").size)
        assertEquals(1, remove(known.getString("doc")).size)
        assertEquals(setOf(".notes.part", ".${"0".repeat(16)}.part"), dir.list()!!.toSet())
        drive.connected = false
        events.clear()
        restarted.refreshStorage()
        assertTrue(partials().isEmpty())
        restarted.close()
        fresh.close()
    }

    @Test fun watchingASeriesSwitchesTheRunningDownload() {
        val files = listOf("Other", "Watched").mapIndexed { i, series ->
            JSONObject(item.toString()).put("id", "${i + 1}-${"b".repeat(64)}").put("series", series).put("name", "$series.mkv").put("size", 2L * CHUNK)
        }
        val fetched = LinkedBlockingQueue<String>()
        val go = java.util.concurrent.Semaphore(0)
        val busy = Downloads(context, PcLink(PairingStore(context.noBackupFilesDir)), { events.add(it) }, {}, {}, { _, _ -> }, { library }, { _, _ -> null },
            { _, _, _ -> }) { path, size ->
            if (path == "/pc/browse") JSONObject().put("files", org.json.JSONArray(files)).put("series", org.json.JSONArray())
                .put("categories", org.json.JSONArray()).toString().toByteArray()
            else {
                fetched.add(path.split("/").let { it[3].take(1) + "@" + it[4].toLong() / CHUNK })
                go.acquire()
                ByteArray(size!!)
            }
        }
        busy.handle(JSONObject().put("action", "pc").put("quiet", true))
        event { it.has("catalog") }
        busy.handle(JSONObject().put("action", "download").put("ids", org.json.JSONArray(files.map { it.getString("id") })).put("location", "app"))
        fun next() = fetched.poll(10, java.util.concurrent.TimeUnit.SECONDS)
        assertEquals("1@0", next())
        busy.watch(Watching("Watched", null))
        go.release(4)
        assertEquals("keeps the finished chunk", listOf("2@0", "2@1", "1@1"), List(3) { next() })
        event { it.optString("message") == "Saved to Library" }
        for (f in files) assertEquals(2L * CHUNK, File(context.filesDir, "episodes/" + f.getString("id")).length())
        busy.close()
    }

    @Test fun pcLibraryStaysBrowsableWhileThePcIsAway() {
        downloads.handle(JSONObject().put("action", "pc").put("quiet", true))
        assertTrue(event { it.has("catalog") }.getBoolean("online"))
        downloads.handle(JSONObject().put("action", "skipWatched").put("enabled", true))
        event { it.optString("type") == "storage" }
        val seen = mutableListOf<JSONObject>()
        val away = Downloads(context, PcLink(PairingStore(context.noBackupFilesDir)), { events.add(it) }, { seen.add(it) }, {}, { _, _ -> }, { library }, { _, _ -> null },
            { _, _, _ -> }) { _, _ -> throw IOException("away") }
        away.restore()
        val cached = event { it.has("catalog") }
        assertFalse(cached.has("online"))
        assertEquals("Show - 49.mkv", cached.getJSONArray("catalog").getJSONObject(0).getString("name"))
        away.handle(JSONObject().put("action", "pc").put("quiet", true))
        val offline = event { it.has("online") }
        assertFalse(offline.getBoolean("online"))
        assertEquals("", offline.getString("message"))
        assertEquals(1, seen.size)
        away.close()
    }

    @Test fun clashesKeepBothAndUnknownManifestsAreLeftAlone() {
        val newer = """{"version":9,"seriesId":"lib:7","title":"Show: Two"}"""
        File(anime, "show_ two").mkdir()
        File(anime, "show_ two/.series.json").writeText(newer)
        val folder = library.add(drive.tree)
        assertEquals("Saved to Library", download(folder))
        assertEquals(newer, File(anime, "show_ two/.series.json").readText())
        val dir = anime.listFiles()!!.single { it.name != "show_ two" }
        assertEquals(Portable.taken("Show_ Two", "lib:7"), dir.name)
        File(dir, "Show - 49.mkv").writeText("other release")
        assertEquals("Saved to Library", download(folder))
        assertEquals("other release", File(dir, "Show - 49.mkv").readText())
        assertArrayEquals(data, File(dir, Portable.otherRelease("Show - 49.mkv", item.getString("id"))).readBytes())
    }

    @Test fun unpluggingKeepsEpisodesAndProgressAndNeverRedirects() {
        File(anime, "Show").mkdir()
        File(anime, "Show/Show - 01.mkv").writeText("video")
        val folder = library.add(drive.tree)
        val id = episodes().single().getString("id")
        library.save(id, 100.0, 1440.0)
        drive.connected = false
        library.scan()
        assertFalse(episodes().single().getBoolean("available"))
        assertFalse(library.reachable(id))
        assertEquals("disconnected", library.locations().single().getString("status"))
        assertTrue(download(folder).contains("not connected"))
        assertEquals(0, requests)
        assertFalse(File(context.filesDir, "episodes/" + item.getString("id")).exists())
        drive.connected = true
        assertEquals(setOf(folder), library.reconnect())
        assertTrue(library.reconnect().isEmpty())
        library.scan(setOf(folder))
        assertTrue(episodes().single().getBoolean("available"))
        assertEquals(100.0, episodes().single().getDouble("position"), 0.0)
    }

    @Test fun copiesShareProgressSavedBeforeTheManifestExisted() {
        val other = File(anime, "Show").apply { mkdir() }
        File(other, "Show - 49.mkv").writeText("video")
        library.add(drive.tree)
        library.save(episodes().single().getString("id"), 200.0, 1440.0)
        File(other, ".series.json").writeText(Portable.merge(null,
            JSONObject("""{"id":"lib:7","series":"Show","offset":48}"""), item, "Show - 49.mkv", null).toString())
        library.scan()
        library.indexDownload(item, File(context.filesDir, "private"))
        assertEquals(listOf(200.0, 200.0), episodes().map { it.getDouble("position") })
        library.save("pc-" + item.getString("id"), 300.0, 1440.0)
        assertEquals(listOf(300.0, 300.0), episodes().map { it.getDouble("position") })
    }
}
