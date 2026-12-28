package dev.anime.player

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import org.json.JSONArray
import org.json.JSONObject

private object Engine {
    init { System.loadLibrary("anime") }
    external fun create(context: Context, surface: Surface): Long
    external fun destroy(handle: Long)
    external fun surface(handle: Long, surface: Surface?): Int
    external fun command(handle: Long, args: Array<out String>): Int
    external fun read(handle: Long, property: String): ByteArray?
    external fun poll(handle: Long): Int
}

/** Decoded size and the turn a phone recording asks for, in degrees. */
internal fun isPortrait(width: Int, height: Int, turn: Int) = if (turn % 180 == 0) height > width else width > height

private const val PEEK = 5 * 60 * 1000L

// A session belongs to one Surface, and can hand its engine to the next one there. All methods run on the same worker,
// including teardown, so no native call can outlive the handle.
internal class Playback(
    private val context: Context,
    private val library: Library,
    val id: String,
    private val start: Double?,
    private val emit: (JSONObject) -> Unit,
    private val remote: JSONObject? = null,
    private val next: JSONObject? = null,
    private val original: Boolean = false,
    private val nextOriginal: Boolean = false
) : AutoCloseable {
    private val store by lazy { Streaming.get(context) }
    private var media: StreamMedia? = null
    private var subtitlesAdded = false
    private var initialPosition = 0.0
    private var peeking = false
    private var opened = 0L
    private var playlist: LocalPlaylist? = null
    private var ahead: ReadAhead? = null
    private var stream: PcStream? = null
    private val progressKey = remote?.optString("episodeId")?.ifBlank { null } ?: id
    private var handle = 0L
    private val files = mutableListOf<DriveFile>()
    /** Files of the session before, which mpv may read until the new one has loaded. */
    private val retired = mutableListOf<DriveFile>()
    var loaded = false
        private set
    /** Unknown until the first picture. */
    private var portrait: Boolean? = null
    private var stats = JSONObject()
    /** Null for a file on this device. */
    private var parts: JSONArray? = null
    private var lastStats = -1000L
    private var paused = true
    private var position = 0.0
    private var ended = false
    /** Plays only the sound, without a surface. */
    var hidden = false
        private set
    private var duration = 0.0
    private var lastSave = 0L
    private var tracks = JSONArray()
    private var trackCount = -1
    private var changed = false
    private var previewing = false
    private var earlyEnds = 0
    private var resumeAfterSeek = false
    /** Between the start and the end of a fast-forward, whose speed can change meanwhile. */
    private var fast = false
    /** Fast-forward started from a pause, which returns afterwards. */
    private var pauseAfterFast = false
    private val preferences = context.getSharedPreferences("playback", Context.MODE_PRIVATE)
    private var fill = preferences.getBoolean("fill", false)

    /** True while a quick reaction matters: until the file plays, and right before it ends. */
    val eager get() = !loaded || (!paused && duration > 0 && duration - position < 1)

    /** Whether nothing would play if left alone. */
    val resting get() = loaded && paused

    /** Where to go on after closing this session early. The library keeps less, such as nothing of the first minute. */
    val point: Double? get() = position.takeUnless { ended }

    private fun applyFit() = command("set", "panscan", if (fill) "1" else "0")

    private fun descriptor(uri: Uri): String {
        val held = DriveFile.open(context, uri, "r")
        files.add(held)
        return "fd://${held.file.fd}"
    }

    private fun command(vararg args: String) {
        check(Engine.command(handle, args) >= 0) { "Player rejected ${args.first()}" }
    }

    private fun read(key: String) = Engine.read(handle, key)?.toString(Charsets.UTF_8)
    private fun seconds(key: String) = read(key)?.toDoubleOrNull()?.takeIf { it.isFinite() && it >= 0 }

    /**
     * Takes over a running engine, which keeps the last picture up and skips setting up video and audio again.
     * Whatever a user can change for one file has to be reset here.
     */
    private fun take(previous: Playback) {
        if (!previous.loaded || previous.files.firstOrNull()?.lost != false || Engine.poll(previous.handle) != 0) {
            previous.close()
            return
        }
        previous.command("set", "pause", "yes")
        previous.save()
        handle = previous.handle
        hidden = previous.hidden
        previous.handle = 0
        retired += previous.files
        previous.files.clear()
        command("set", "speed", "1")
        command("set", "aid", "auto")
        command("set", "sid", "auto")
    }

    /** Continues with the engine of a previous session on the same surface, if there is one. */
    fun open(surface: Surface?, width: Int, height: Int, startPaused: Boolean, previous: Playback? = null) {
        previous?.let(::take)
        val resume = start ?: library.resume(progressKey)
        initialPosition = resume
        position = resume
        peeking = library.watched(progressKey)
        opened = SystemClock.elapsedRealtime()
        paused = startPaused
        val video = if (remote == null) descriptor(library.uri(id)) else {
            val item = StreamMedia(store, PcLink.get(context), remote, if (original) 0 else store.quality)
            media = item
            if (item.quality != 0) {
                LocalPlaylist(item).also { playlist = it }.url
            } else {
                store.open(item.id)
                val source = PcStream(context, item)
                stream = source
                "fd://${source.file.fd}"
            }
        }
        if (handle == 0L) handle = Engine.create(context.applicationContext, checkNotNull(surface) { "No surface" })
        check(handle != 0L) { "Cannot initialize mpv" }
        if (surface != null) show(surface, width, height)
        command("loadfile", video, "replace", "-1", "start=$resume")
    }

    /** Goes on without a picture, so the surface can disappear. False when there is no sound to go on with. */
    fun hide(): Boolean {
        if (hidden) return true
        if (!loaded || paused || read("current-tracks/audio/id") == null) return false
        // Without a video track nothing is decoded for it. Changing the output waits until the surface is unused.
        command("set", "vid", "no")
        command("set", "vo", "null")
        check(Engine.surface(handle, null) >= 0) { "Cannot leave the surface" }
        hidden = true
        return true
    }

    /** Adjusts to the size of the surface, and brings the picture back after [hide]. */
    fun show(surface: Surface, width: Int, height: Int) {
        if (hidden) check(Engine.surface(handle, surface) >= 0) { "Cannot use the surface" }
        command("set", "android-surface-size", "${width}x$height")
        if (!hidden) return
        hidden = false
        command("set", "vo", "gpu")
        command("set", "vid", video() ?: "auto")
    }

    private fun video(): String? {
        for (i in 0 until (read("track-list/count")?.toIntOrNull() ?: 0)) {
            val key = "track-list/$i/"
            if (read(key + "type") == "video" && read(key + "albumart") != "yes") return read(key + "id")
        }
        return null
    }

    fun pause() {
        resumeAfterSeek = false
        paused = true
        if (loaded) {
            fast = false
            command("set", "speed", "1")
            command("set", "pause", "yes")
            tick()
            save()
        }
    }

    fun play() {
        if (previewing) resumeAfterSeek = true
        else if (!loaded) paused = false
        else if (paused) control(JSONObject().put("action", "toggle"))
    }

    fun skip(seconds: Double) = control(JSONObject().put("action", "seek").put("seconds", position + seconds))

    fun control(message: JSONObject) {
        if (!loaded) return
        when (message.getString("action")) {
            "toggle" -> {
                if (read("eof-reached") == "yes") command("seek", "0", "absolute")
                command("set", "pause", if (paused) "no" else "yes")
            }
            "fit" -> {
                fill = !fill
                applyFit()
                preferences.edit().putBoolean("fill", fill).apply()
            }
            "preview" -> {
                if (!previewing) {
                    previewing = true
                    resumeAfterSeek = !paused
                    command("set", "pause", "yes")
                }
                val target = message.getDouble("seconds").coerceIn(0.0, duration)
                if (!message.optBoolean("exact")) command("seek", target.toString(), "absolute+keyframes")
                // Rewinding: let every picture appear before asking for the next one.
                else if (read("seeking") != "yes") command("seek", target.toString(), "absolute+exact")
                return
            }
            "fast" -> {
                val enabled = message.has("speed")
                if (enabled && !fast) pauseAfterFast = paused
                fast = enabled
                command("set", "speed", if (enabled) message.getDouble("speed").toString() else "1")
                if (pauseAfterFast) command("set", "pause", if (enabled) "no" else "yes")
                if (!enabled) pauseAfterFast = false
            }
            "seek" -> {
                val target = message.getDouble("seconds").coerceIn(0.0, duration)
                command("seek", target.toString(), "absolute+exact")
                if (previewing && resumeAfterSeek) command("set", "pause", "no")
                previewing = false
            }
            "track" -> {
                val key = if (message.getString("type") == "sub") "sid" else "aid"
                val track = message.getInt("id")
                command("set", key, if (track < 0) "no" else track.toString())
                trackCount = -1
            }
        }
        tick()
    }

    fun tick() {
        check(stream?.failed != true && playlist?.failed != true) { "PC stream interrupted" }
        if (files.firstOrNull()?.lost == true) throw DriveLostException()
        when (Engine.poll(handle)) {
            -1 -> error("Media failed to load")
            1 -> {
                loaded = true
                release(retired)
                val upcoming = next?.takeIf { store.preload }?.let { StreamMedia(store, PcLink.get(context), it, if (nextOriginal) 0 else store.quality) }
                if (media != null || upcoming != null) {
                    ahead = ReadAhead(store).also { it.begin(media, upcoming, initialPosition) { emit(store.state()) } }
                }
                applyFit()
                if (remote == null) for ((i, uri) in library.subtitles(id).withIndex()) {
                    runCatching {
                        command("sub-add", descriptor(uri), "auto", "External ${i + 1}")
                    }.onFailure { Log.w("AnimePlayer", "Cannot add subtitle", it) }
                }
                command("set", "pause", if (paused) "yes" else "no")
                Log.i("AnimePlayer", "Video output ${read("current-vo")}, decoder ${read("hwdec-current")}")
            }
        }
        if (!loaded || previewing) return
        playlist?.takeIf { it.hasSubtitles && !subtitlesAdded }?.let {
            subtitlesAdded = true
            runCatching { command("sub-add", it.subtitles, "select", "Embedded subtitles") }
        }
        val now = SystemClock.elapsedRealtime()
        val wasPaused = paused
        paused = read("pause") == "yes"
        duration = seconds("duration") ?: duration
        ended = read("eof-reached") == "yes" && duration > 0 && read("seeking") != "yes"
        // Losing the drive also looks like the end of the file. Never record that as watched.
        // Android can take a moment to notice, so an early end on a drive has to last before it counts.
        if (ended && (seconds("time-pos") ?: position) < duration - 10) {
            check(remote == null) { "Incomplete PC stream" }
            if (!library.reachable(id)) throw DriveLostException()
            if (files.first().proxied && ++earlyEnds <= 10) ended = false
        } else earlyEnds = 0
        val current = if (ended) duration else seconds("time-pos")
        if (current != null && current != position) {
            position = current
            changed = true
        }
        if ((paused && !wasPaused) || now - lastSave >= 5000) save()
        val count = read("track-list/count")?.toIntOrNull() ?: 0
        if (count != trackCount) {
            trackCount = count
            tracks = JSONArray()
            for (i in 0 until count) {
                val key = "track-list/$i/"
                val type = read(key + "type")
                if (type != "sub" && type != "audio") continue
                val number = read(key + "id")?.toIntOrNull() ?: continue
                val title = listOfNotNull(read(key + "lang"), read(key + "title"))
                    .filter { it.isNotBlank() }.joinToString(" · ").ifBlank { "Track $number" }
                tracks.put(JSONObject().put("type", type).put("id", number)
                    .put("title", title).put("selected", read(key + "selected") == "yes"))
            }
        }
        if (portrait == null) {
            val w = read("video-params/dw")?.toIntOrNull()
            val h = read("video-params/dh")?.toIntOrNull()
            if (w != null && h != null) portrait = isPortrait(w, h, read("video-params/rotate")?.toIntOrNull() ?: 0)
        }
        if (now - lastStats >= 1000) {
            lastStats = now
            parts = media?.loaded(duration)?.let { list -> JSONArray(list.map { JSONArray(listOf(it.first, it.second)) }) }
            stats = JSONObject()
                .put("codec", read("video-format"))
                .put("decoder", read("hwdec-current") ?: "no")
                .put("resolution", "${read("width") ?: "?"} × ${read("height") ?: "?"}")
                .put("dropped", read("frame-drop-count"))
                .put("decoderDropped", read("decoder-frame-drop-count"))
                .put("sync", read("avsync")?.toDoubleOrNull()?.takeIf { it.isFinite() }?.let { (it * 1000).toInt() })
        }
        // Null leaves a field out: the quality of a local file, a shape that isn't known yet.
        emit(JSONObject().put("quality", media?.quality).put("portrait", portrait).put("loaded", parts).put("stats", stats).put("type", "player").put("id", id).put("paused", paused)
            .put("ended", ended).put("fill", fill).put("background", hidden)
            .put("position", position).put("duration", duration).put("tracks", tracks))
    }

    private fun save() {
        if (!changed) return
        // A short look at a watched episode doesn't undo that, as on the desktop.
        if (peeking && SystemClock.elapsedRealtime() - opened < PEEK && !OfflineSync.finished(position, duration)) return
        library.save(progressKey, position, duration)
        changed = false
        lastSave = SystemClock.elapsedRealtime()
    }

    override fun close() {
        try {
            save()
        } finally {
            ahead?.close()
            ahead = null
            playlist?.close()
            playlist = null
            stream?.cancel()
            if (handle != 0L) Engine.destroy(handle)
            stream?.close()
            stream = null
            media?.takeIf { it.quality == 0 }?.let { store.close(it.id) }
            media = null
            handle = 0L
            release(retired)
            release(files)
        }
    }

    private fun release(list: MutableList<DriveFile>) {
        list.forEach { runCatching { it.close() } }
        list.clear()
    }
}
