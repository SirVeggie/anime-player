package dev.anime.player

import android.app.*
import android.content.Context
import android.content.Intent
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.IBinder
import android.util.Log

/**
 * Keeps the app running while the player's sound goes on with the screen off, and shows its controls on the lock screen.
 * The player itself stays in the activity. Only for the UI thread.
 */
class PlayingService : Service() {
    private var controller: MediaController? = null
    private val changes = object : MediaController.Callback() {
        override fun onPlaybackStateChanged(state: PlaybackState?) = refresh()
        override fun onMetadataChanged(metadata: MediaMetadata?) = refresh()
    }

    private val playing get() = controller?.playbackState?.state != PlaybackState.STATE_PAUSED

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == TOGGLE) {
            controller?.transportControls?.run { if (playing) pause() else play() }
            if (controller == null) stopSelf()
            return START_NOT_STICKY
        }
        running = this
        if (controller == null) token?.let { controller = MediaController(this, it).apply { registerCallback(changes) } }
        // Android insists on this after a start, even when there is nothing left to do.
        startForeground(ID, notification())
        if (token == null) stopSelf()
        return START_NOT_STICKY
    }

    private fun refresh() {
        if (running === this && token != null) startForeground(ID, notification())
    }

    private fun notification(): Notification {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, "Playback with the screen off", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val toggle = PendingIntent.getService(this, 0, Intent(this, PlayingService::class.java).setAction(TOGGLE), PendingIntent.FLAG_IMMUTABLE)
        val icon = android.graphics.drawable.Icon.createWithResource(this,
            if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play)
        val about = controller?.metadata
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(about?.getString(MediaMetadata.METADATA_KEY_TITLE)?.ifBlank { null } ?: "Kinokoi")
            .setContentText(about?.getString(MediaMetadata.METADATA_KEY_ARTIST))
            .setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(icon, if (playing) "Pause" else "Play", toggle).build())
            .setStyle(Notification.MediaStyle().setMediaSession(token).setShowActionsInCompactView(0))
            .build()
    }

    override fun onDestroy() {
        controller?.unregisterCallback(changes)
        controller = null
        if (running === this) running = null
        super.onDestroy()
    }

    companion object {
        private const val ID = 1
        private const val CHANNEL = "playing"
        private const val TOGGLE = "toggle"
        /** Null while nothing should run. */
        private var token: MediaSession.Token? = null
        private var running: PlayingService? = null

        fun start(context: Context, session: MediaSession.Token): Boolean {
            token = session
            return try {
                context.startForegroundService(Intent(context, PlayingService::class.java))
                true
            } catch (e: RuntimeException) {
                Log.w("AnimePlayer", "Cannot play with the screen off", e)
                token = null
                false
            }
        }

        /** A service that hasn't started yet stops itself then. Stopping it before that would crash the app. */
        fun stop() {
            token = null
            running?.stopSelf()
        }
    }
}
