package dev.anime.player

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.os.Bundle
import android.database.MatrixCursor
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class LibraryTest {
    private val tree = DocumentsContract.buildTreeDocumentUri("test.media", "root")
    private val context = RuntimeEnvironment.getApplication()
    private var accessible = true
    private var videoPresent = true
    private var allowDelete = false
    private var documentName = "Frieren - 01.mkv"
    private val provider = object : ContentProvider() {
        override fun onCreate() = true
        override fun getType(uri: Uri) = null
        override fun insert(uri: Uri, values: ContentValues?) = error("Unexpected write")
        override fun update(uri: Uri, values: ContentValues?, s: String?, args: Array<out String>?) = error("Unexpected write")
        override fun delete(uri: Uri, s: String?, args: Array<out String>?) = error("Unexpected delete")
        override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
            check(method == "android:deleteDocument")
            val target = extras?.getParcelable("uri", Uri::class.java)
            check(target == DocumentsContract.buildDocumentUriUsingTree(tree, "ep"))
            if (!allowDelete) throw SecurityException()
            videoPresent = false
            return Bundle()
        }
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                           args: Array<out String>?, sort: String?): MatrixCursor {
            if (!accessible) throw SecurityException()
            val cursor = MatrixCursor(projection!!)
            fun addRow(id: String, name: String, type: String?) = cursor.addRow(projection.map {
                when (it) { "document_id" -> id; "_display_name" -> name; "mime_type" -> type; else -> 0 } })
            return cursor.apply {
                when {
                    uri.lastPathSegment == "ep" -> addRow("ep", documentName, "video/x-matroska")
                    uri.lastPathSegment != "children" -> addRow("root", "Anime", DocumentsContract.Document.MIME_TYPE_DIR)
                    DocumentsContract.getDocumentId(uri) == "root" ->
                        addRow("show", "Frieren", DocumentsContract.Document.MIME_TYPE_DIR)
                    videoPresent -> {
                        addRow("ep", "Frieren - 01.mkv", "video/x-matroska")
                        addRow("sub", "Frieren - 01.en.ass", "text/plain")
                        addRow("other", "Frieren - 02.ass", "text/plain")
                    }
                }
            }
        }
    }

    @Test fun categoryAndCoverFollowUniqueFileMatchAndLocalOverridesSurviveOffline() {
        provider.attachInfo(context, android.content.pm.ProviderInfo().apply { authority = "test.media" })
        ShadowContentResolver.registerProviderInternal("test.media", provider)
        val library = Library(context)
        library.add(tree)
        val data = JSONObject("""{"categories":["Ongoing","Completed"],"series":[
          {"series":"Beyond Journey's End","category":"Ongoing","poster":"abc"}],
          "files":[{"id":"123","name":"Frieren - 01.mkv","series":"Beyond Journey's End"}]}""")
        library.updateCategories(data)
        val ep = library.snapshot().getJSONArray("episodes").getJSONObject(0)
        assertEquals("Ongoing", ep.getString("category"))
        assertEquals("abc", ep.getString("poster"))
        assertEquals("123", ep.getString("pcId"))
        library.assign("Frieren", "Trip")
        data.getJSONArray("series").getJSONObject(0).put("category","Completed")
        library.updateCategories(data)
        library.close()
        val reopened = Library(context)
        fun episode() = reopened.snapshot().getJSONArray("episodes").getJSONObject(0)
        assertEquals("Trip", episode().getString("category"))
        assertTrue(episode().getBoolean("customCategory"))
        reopened.assign("Frieren", "")
        assertEquals("Completed", episode().getString("category"))
        data.getJSONArray("files").put(JSONObject().put("name","Frieren - 01.mkv").put("series","Other"))
        reopened.updateCategories(data)
        assertEquals("Uncategorised", episode().getString("category"))
        assertFalse(episode().has("pcId"))
        reopened.close()
    }

    @Test fun originalDeletionRequiresWriteAccessAndMatchingVideoAndKeepsProgress() {
        provider.attachInfo(context, android.content.pm.ProviderInfo().apply { authority = "test.media" })
        ShadowContentResolver.registerProviderInternal("test.media", provider)
        val library = Library(context)
        val folder = library.add(tree)
        fun episode() = library.snapshot().getJSONArray("episodes").getJSONObject(0)
        val id = episode().getString("id")
        assertEquals("Anime/Frieren/Frieren - 01.mkv", episode().getString("filePath"))
        library.save(id, 120.0, 1440.0)
        assertFalse(episode().getBoolean("writable"))
        assertThrows(IllegalStateException::class.java) { library.deleteOriginal(id) }
        context.contentResolver.takePersistableUriPermission(tree,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        assertTrue(episode().getBoolean("writable"))
        assertThrows(Exception::class.java) { library.deleteOriginal(id) }
        allowDelete = true
        documentName = "different.mkv"
        assertThrows(IllegalStateException::class.java) { library.deleteOriginal(id) }
        assertTrue(videoPresent)
        assertEquals(id, episode().getString("id"))
        assertEquals(1, library.subtitles(id).size)
        documentName = "Frieren - 01.mkv"
        library.deleteOriginal(id)
        assertFalse(videoPresent)
        assertTrue(library.subtitles(id).isEmpty())
        assertEquals(0, library.snapshot().getJSONArray("episodes").length())
        assertEquals(120.0, library.resume(id), 0.001)
        library.forget(folder)
        assertFalse(context.contentResolver.persistedUriPermissions.any { it.uri == tree })
        library.close()
    }

    @Test fun sortingAndItsMixedCategoriesSurviveARestart() {
        val library = Library(context)
        library.setSort("recent")
        library.setFlat("watched", true)
        library.setFlat("title", true)
        library.setFlat("title", false)
        library.close()
        val reopened = Library(context).snapshot()
        assertEquals("recent", reopened.getString("sort"))
        assertEquals("[\"watched\"]", reopened.getJSONArray("flat").toString())
    }

    @Test fun offlineLifecycle() {
        provider.attachInfo(context, android.content.pm.ProviderInfo().apply { authority = "test.media" })
        ShadowContentResolver.registerProviderInternal("test.media", provider)
        val library = Library(context)
        val folder = library.add(tree)
        val ep = library.snapshot().getJSONArray("episodes").getJSONObject(0)
        val id = ep.getString("id")
        assertEquals("Frieren", ep.getString("series"))
        assertEquals("ep", library.uri(id).lastPathSegment)
        assertEquals("sub", library.subtitles(id).single().lastPathSegment)
        library.save(id, 112.5, 1440.0)
        library.close()

        val reopened = Library(context)
        accessible = false
        assertThrows(Library.ScanException::class.java) { reopened.scan() }
        assertEquals(1, reopened.snapshot().getJSONArray("episodes").length())
        accessible = true
        reopened.scan()
        assertEquals(112.5, reopened.resume(id), 0.001)
        reopened.forget(folder)
        assertEquals(0, reopened.snapshot().getJSONArray("episodes").length())
        reopened.add(tree)
        assertEquals(112.5, reopened.resume(id), 0.001)
        reopened.save(id, 1439.0, 1440.0)
        assertEquals(0.0, reopened.resume(id), 0.001)
        videoPresent = false
        reopened.scan()
        assertTrue(reopened.subtitles(id).isEmpty())
        assertEquals(0, reopened.snapshot().getJSONArray("episodes").length())
        reopened.close()
    }
}
