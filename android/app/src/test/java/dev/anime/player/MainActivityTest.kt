package dev.anime.player

import android.content.Intent
import android.content.pm.ActivityInfo
import android.net.Uri
import android.webkit.WebView
import android.widget.FrameLayout
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.Base64

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34, 35])
class MainActivityTest {
    @Test fun launcherHasSeparateArtworkAndBackground() {
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        val icon = app.getDrawable(app.applicationInfo.icon) as android.graphics.drawable.AdaptiveIconDrawable
        assertNotNull(icon.foreground)
        assertNotNull(icon.background)
    }

    @Test fun shellStartsAndStopsWithoutFolders() {
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        val content = controller.get().findViewById<FrameLayout>(android.R.id.content)
        val root = content.getChildAt(0) as FrameLayout
        val web = root.getChildAt(1) as WebView
        assertEquals("https://appassets.androidplatform.net/index.html", web.url)
        assertFalse(web.settings.allowFileAccess)
        assertFalse(web.settings.allowContentAccess)
        assertNotNull(shadowOf(web).getJavascriptInterface("Native"))
        controller.pause().stop().destroy()
    }

    @Test fun playerTurnsTheScreenToTheVideoUntilItCloses() {
        assertFalse(isPortrait(1920, 1080, 0))
        assertTrue(isPortrait(1080, 1920, 0))
        assertTrue("recorded upright", isPortrait(1920, 1080, 270))
        val controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        val activity = controller.get()
        val free = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        activity.turn(true)
        assertEquals("nothing plays", free, activity.requestedOrientation)
        activity.hold()
        assertEquals(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE, activity.requestedOrientation)
        activity.turn(true)
        activity.hold()
        assertEquals("kept for the next episode", ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT, activity.requestedOrientation)
        activity.release()
        activity.turn(false)
        assertEquals("a late event changes nothing", free, activity.requestedOrientation)
        val library = Library(activity)
        library.setRotate(false)
        activity.hold()
        activity.turn(true)
        assertEquals("turned off", free, activity.requestedOrientation)
        library.setRotate(true)
        assertEquals(10, library.skip)
        library.setSkip(15)
        assertEquals(15, Library(activity).run { skip.also { close() } })
        library.setSkip(10)
        assertFalse(library.screenOff)
        library.setScreenOff(true)
        assertTrue(Library(activity).run { screenOff.also { close() } })
        library.setScreenOff(false)
        library.close()
        controller.pause().stop().destroy()
    }

    @Test fun mediaButtonsControlOnlyAnOpenPlayer() {
        val calls = mutableListOf<String>()
        val buttons = MediaButtons(org.robolectric.RuntimeEnvironment.getApplication(), object : MediaButtons.Handler {
            override fun play() { calls += "play" }
            override fun pause() { calls += "pause" }
            override fun next() { calls += "next" }
            override fun previous() { calls += "previous" }
            override fun skip(direction: Int) { calls += "skip $direction" }
            override fun seek(seconds: Double) { calls += "seek $seconds" }
        })
        val next = android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_MEDIA_NEXT)
        assertFalse("nothing plays", buttons.active || buttons.key(next))
        buttons.open()
        buttons.update(false, 12.0)
        assertTrue(buttons.active)
        assertFalse("not a media key", buttons.key(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_A)))
        buttons.visible(false)
        assertFalse("in the background", buttons.active)
        buttons.visible(true)
        assertTrue(buttons.active)
        buttons.shut()
        buttons.visible(true)
        assertFalse("closed", buttons.active)
        buttons.close()
    }

    @Test fun serviceShowsThePlayerAndAlwaysReachesTheForeground() {
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        val session = android.media.session.MediaSession(app, "test")
        assertTrue(PlayingService.start(app, session.sessionToken))
        val service = Robolectric.buildService(PlayingService::class.java, shadowOf(app).nextStartedService).create().startCommand(0, 1)
        assertNotNull(shadowOf(service.get()).lastForegroundNotification)
        assertFalse(shadowOf(service.get()).isStoppedBySelf)
        PlayingService.stop()
        assertTrue(shadowOf(service.get()).isStoppedBySelf)
        service.destroy()
        // Turned on again before the service came up.
        assertTrue(PlayingService.start(app, session.sessionToken))
        PlayingService.stop()
        val late = Robolectric.buildService(PlayingService::class.java, shadowOf(app).nextStartedService).create().startCommand(0, 1)
        assertNotNull(shadowOf(late.get()).lastForegroundNotification)
        assertTrue(shadowOf(late.get()).isStoppedBySelf)
        late.destroy()
        session.release()
    }

    private fun link(name: String) = Intent(Intent.ACTION_VIEW, Uri.parse("kinokoi://pair#" + Base64.getUrlEncoder().withoutPadding()
        .encodeToString("""{"v":1,"name":"$name","cert":"${"ab".repeat(32)}","addresses":["192.168.1.5:47630"],"code":"${"cd".repeat(16)}"}""".toByteArray())))

    private fun question() = PcLink.get(org.robolectric.RuntimeEnvironment.getApplication()).state().optJSONObject("offer")?.getString("name")

    @Test fun pairingLinksAskOnColdStartAndWhileRunning() {
        val link = PcLink.get(org.robolectric.RuntimeEnvironment.getApplication())
        fun answer() = link.dismiss(link.state().getJSONObject("offer").getInt("id"))
        var controller = Robolectric.buildActivity(MainActivity::class.java, link("First PC")).setup()
        assertEquals("First PC", question())
        answer()
        controller.newIntent(link("Second PC"))
        assertEquals("Second PC", question())
        assertEquals("none", link.state().getString("state"))
        answer()
        controller.newIntent(Intent(Intent.ACTION_VIEW, Uri.parse("kinokoi://pair#nonsense")))
        assertNull(question())
        controller.pause().stop().destroy()
        // Opening the app from recents repeats its old intent.
        controller = Robolectric.buildActivity(MainActivity::class.java, link("Old PC").addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)).setup()
        assertNull(question())
        controller.pause().stop().destroy()
    }

    @Test fun shipsNoPrivateAddress() {
        assertTrue(BuildConfig.SITE.startsWith("https://"))
        assertEquals(listOf("SITE"), BuildConfig::class.java.fields.map { it.name }
            .filter { it !in listOf("DEBUG", "APPLICATION_ID", "BUILD_TYPE", "VERSION_CODE", "VERSION_NAME") })
        val app = org.robolectric.RuntimeEnvironment.getApplication()
        val found = app.packageManager.queryIntentActivities(link("PC").addCategory(Intent.CATEGORY_BROWSABLE), 0)
        assertEquals(listOf("dev.anime.player.MainActivity"), found.map { it.activityInfo.name })
    }
}
