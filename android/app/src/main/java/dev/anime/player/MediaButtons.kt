package dev.anime.player

import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.SystemClock
import android.view.KeyEvent
import kotlin.math.abs

/** Lets headsets, keyboards and other remotes control the open player. Only for the UI thread. */
internal class MediaButtons(context: Context, private val handler: Handler) : AutoCloseable {
    interface Handler {
        fun play()
        fun pause()
        fun next()
        fun previous()
        /** 1 is forward, -1 is back. */
        fun skip(direction: Int)
        fun seek(seconds: Double)
    }

    private val session = MediaSession(context, "Kinokoi")
    private var open = false
    private var visible = true
    private var state = PlaybackState.STATE_NONE
    private var position = 0L
    private var updated = 0L
    private var title = ""
    private var series = ""
    private var duration = 0L

    init {
        session.setCallback(object : MediaSession.Callback() {
            override fun onPlay() = handler.play()
            override fun onPause() = handler.pause()
            override fun onStop() = handler.pause()
            override fun onSkipToNext() = handler.next()
            override fun onSkipToPrevious() = handler.previous()
            override fun onFastForward() = handler.skip(1)
            override fun onRewind() = handler.skip(-1)
            override fun onSeekTo(pos: Long) = handler.seek(pos / 1000.0)
        })
        if (android.os.Build.VERSION.SDK_INT < 28) {
            @Suppress("DEPRECATION")
            session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
        }
    }

    val active get() = session.isActive
    val token: MediaSession.Token get() = session.sessionToken

    /** What the lock screen shows. */
    fun describe(title: String, series: String) {
        this.title = title
        this.series = series
        duration = 0
        describe()
    }

    private fun describe() = session.setMetadata(MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title).putString(MediaMetadata.METADATA_KEY_ARTIST, series)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, if (duration > 0) duration else -1).build())

    fun open() {
        open = true
        report(PlaybackState.STATE_BUFFERING, 0)
        session.isActive = visible
    }

    fun shut() {
        open = false
        session.isActive = false
        report(PlaybackState.STATE_NONE, 0)
    }

    /** In the background there is usually no player to control, so the buttons are left to other apps. */
    fun visible(value: Boolean) {
        visible = value
        session.isActive = open && value
    }

    fun update(paused: Boolean, seconds: Double, length: Double = 0.0) {
        if (!open) return
        if ((length * 1000).toLong() != duration) {
            duration = (length * 1000).toLong()
            describe()
        }
        val now = if (paused) PlaybackState.STATE_PAUSED else PlaybackState.STATE_PLAYING
        val to = (seconds * 1000).toLong()
        val expected = position + if (paused) 0 else SystemClock.elapsedRealtime() - updated
        // Others work out the position in between by themselves.
        if (now != state || abs(to - expected) > 1500) report(now, to)
    }

    private fun report(state: Int, position: Long) {
        this.state = state
        this.position = position
        updated = SystemClock.elapsedRealtime()
        session.setPlaybackState(PlaybackState.Builder().setActions(ACTIONS)
            .setState(state, position, if (state == PlaybackState.STATE_PLAYING) 1f else 0f, updated).build())
    }

    /** Keys that arrive at the window. The page would otherwise swallow them. */
    fun key(event: KeyEvent) = active && event.keyCode in KEYS && session.controller.dispatchMediaButtonEvent(event)

    override fun close() {
        session.isActive = false
        session.release()
    }

    private companion object {
        const val ACTIONS = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_STOP or PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_FAST_FORWARD or PlaybackState.ACTION_REWIND or PlaybackState.ACTION_SEEK_TO
        val KEYS = setOf(KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
            KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_MEDIA_STOP, KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_PREVIOUS,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND)
    }
}
