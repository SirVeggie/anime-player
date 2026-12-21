package dev.anime.player

import android.webkit.WebView
import android.widget.FrameLayout
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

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
}
