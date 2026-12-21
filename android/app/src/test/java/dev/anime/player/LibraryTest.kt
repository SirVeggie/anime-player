package dev.anime.player

import android.content.ContentProvider
import android.content.ContentValues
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
    private val provider = object : ContentProvider() {
        override fun onCreate() = true
        override fun getType(uri: Uri) = null
        override fun insert(uri: Uri, values: ContentValues?) = error("Unexpected write")
        override fun update(uri: Uri, values: ContentValues?, s: String?, args: Array<out String>?) = error("Unexpected write")
        override fun delete(uri: Uri, s: String?, args: Array<out String>?) = error("Unexpected delete")
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                           args: Array<out String>?, sort: String?): MatrixCursor {
            if (!accessible) throw SecurityException()
            return MatrixCursor(projection!!).apply {
                when {
                    uri.lastPathSegment != "children" -> addRow(arrayOf("Anime"))
                    DocumentsContract.getDocumentId(uri) == "root" ->
                        addRow(arrayOf("show", "Frieren", DocumentsContract.Document.MIME_TYPE_DIR))
                    videoPresent -> {
                        addRow(arrayOf("ep", "Frieren - 01.mkv", "video/x-matroska"))
                        addRow(arrayOf("sub", "Frieren - 01.en.ass", "text/plain"))
                        addRow(arrayOf("other", "Frieren - 02.ass", "text/plain"))
                    }
                }
            }
        }
    }

    @Test fun categoryAndCoverFollowUniqueFileMatchAndLocalOverridesSurviveOffline() {
        provider.attachInfo(context, null)
        ShadowContentResolver.registerProviderInternal("test.media", provider)
        val library = Library(context)
        library.add(tree)
        val data = JSONObject("""{"categories":["Ongoing","Completed"],"series":[
          {"series":"Beyond Journey's End","category":"Ongoing","poster":"abc"}],
          "files":[{"name":"Frieren - 01.mkv","series":"Beyond Journey's End"}]}""")
        library.updateCategories(data)
        val ep = library.snapshot().getJSONArray("episodes").getJSONObject(0)
        assertEquals("Ongoing", ep.getString("category"))
        assertEquals("abc", ep.getString("poster"))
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
        reopened.close()
    }

    @Test fun offlineLifecycle() {
        provider.attachInfo(context, null)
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
