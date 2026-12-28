package dev.anime.player

import android.annotation.SuppressLint
import android.app.Activity
import android.content.*
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.media.*
import android.os.*
import android.provider.DocumentsContract
import android.util.Log
import android.view.*
import android.webkit.*
import android.widget.FrameLayout
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class MainActivity : Activity(), SurfaceHolder.Callback {
    private val worker = Executors.newSingleThreadScheduledExecutor()
    /** AniList scores, in order and without waiting for downloads. */
    private val scores = Executors.newSingleThreadExecutor()
    private val link by lazy { PcLink.get(this) }
    private val posters by lazy { Posters(applicationContext, link) }
    private val artwork by lazy { Artwork(contentResolver) }
    private val catalog = lazy { Library(applicationContext, posters) }
    private val library by catalog
    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    private val audio by lazy { getSystemService(AudioManager::class.java) }
    private val focus by lazy {
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
            .setOnAudioFocusChangeListener { if (it < 0) enqueue { playback?.pause() } }
            .build()
    }
    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = enqueue { playback?.pause() }
    }

    internal val buttons by lazy {
        MediaButtons(this, object : MediaButtons.Handler {
            override fun play() {
                if (audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) enqueue { playback?.play() }
            }
            override fun pause() = enqueue { playback?.pause() }
            // The page knows which episodes are around this one.
            override fun next() = emit(JSONObject().put("type", "media").put("key", "next"))
            override fun previous() = emit(JSONObject().put("type", "media").put("key", "previous"))
            override fun skip(direction: Int) = enqueue { playback?.skip(direction * library.skip.toDouble()) }
            override fun seek(seconds: Double) =
                enqueue { playback?.control(JSONObject().put("action", "seek").put("seconds", seconds)) }
        })
    }

    override fun dispatchKeyEvent(event: KeyEvent) = buttons.key(event) || super.dispatchKeyEvent(event)

    // Worker-owned state. A surface can disappear while the app is backgrounded.
    private var screen: Surface? = null
    private var width = 0
    private var height = 0
    private var requested: String? = null
    private var nextStream: String? = null
    private var original = false
    private var nextOriginal = false
    private var streamId: String? = null
    private var requestedStart: Double? = null
    private var pcLibrary: JSONObject? = null
    private var playback: Playback? = null
    private var startPaused = false
    /** When playback without a screen last had something to do, and when the CPU was last kept awake for it. */
    private var busyAt = 0L
    private var wokenAt = 0L

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_MUSIC
        root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)
        root.addView(SurfaceView(this).apply { holder.addCallback(this@MainActivity) })
        web = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            webViewClient = LocalAssets()
            addJavascriptInterface(object {
                @JavascriptInterface
                fun post(json: String) {
                    runOnUiThread { if (!isDestroyed) dispatch(JSONObject(json)) }
                }
            }, "Native")
        }
        root.addView(web)
        setContentView(root)
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            root.setOnApplyWindowInsetsListener { v, insets ->
                val padding = insets.getInsets(WindowInsets.Type.systemBars() or
                    WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                v.setPadding(padding.left, padding.top, padding.right, padding.bottom)
                WindowInsets.CONSUMED
            }
            window.insetsController?.systemBarsBehavior =
                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT
            ) { event("back") }
        }
        registerReceiver(noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
        registerReceiver(drives, IntentFilter().apply {
            for (action in listOf(Intent.ACTION_MEDIA_MOUNTED, Intent.ACTION_MEDIA_EJECT, Intent.ACTION_MEDIA_UNMOUNTED,
                Intent.ACTION_MEDIA_REMOVED, Intent.ACTION_MEDIA_BAD_REMOVAL)) addAction(action)
            addDataScheme("file")
        })
        link.listener = linkChanged
        link.onNetwork = networkChanged
        // A restored activity still carries the link it was once opened with.
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) openLink(intent)
        web.loadUrl("https://appassets.androidplatform.net/index.html")
        worker.scheduleWithFixedDelay({ guarded { playback?.let(::follow); tend() } }, 250, 300, TimeUnit.MILLISECONDS)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openLink(intent)
    }

    /** The screen is off and the sound goes on. Only the UI thread changes it. */
    @Volatile private var away = false
    private var started = false
    private val wake by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Kinokoi:screen-off")
            .apply { setReferenceCounted(false) }
    }

    /** False when playback should pause as usual, such as after leaving for another app. */
    private fun goAway(): Boolean {
        if (away) return true
        if (!watching || !library.screenOff || getSystemService(PowerManager::class.java).isInteractive) return false
        if (!PlayingService.start(this, buttons.token)) return false
        away = true
        enqueue {
            busyAt = SystemClock.elapsedRealtime()
            wokenAt = 0
            if (playback?.hide() != true) {
                rest()
                runOnUiThread { comeBack() }
            } else tend()
        }
        return true
    }

    private fun comeBack() {
        if (!away) return
        away = false
        PlayingService.stop()
        if (!started) buttons.visible(false)
    }

    /** Keeps the CPU awake while the sound goes on without a screen. After a long pause, playback ends. */
    private fun tend() {
        if (!away) return
        val session = playback ?: return
        val now = SystemClock.elapsedRealtime()
        if (!session.resting) {
            busyAt = now
            // Runs out by itself, which leaves enough time to start the next episode.
            if (wokenAt == 0L || now - wokenAt > WAKE / 2) {
                wokenAt = now
                wake.acquire(WAKE)
            }
        } else if (now - busyAt > PATIENCE) {
            suspendPlayback()
            runOnUiThread { comeBack() }
        }
    }

    private fun rest() {
        startPaused = true
        playback?.let { it.pause(); syncPc() }
    }

    /** Closes the engine but keeps the place, for when the player is on screen again. */
    private fun suspendPlayback() {
        startPaused = true
        playback?.let { requestedStart = it.point }
        stopPlayback()
    }

    private var following: Playback? = null

    /** Updates a session, and keeps a closer eye on it while it starts or is about to end. */
    private fun follow(session: Playback) {
        session.tick()
        if (!session.eager || following === session || worker.isShutdown) return
        following = session
        worker.schedule({
            if (following === session) following = null
            guarded { if (playback === session) follow(session) }
        }, 40, TimeUnit.MILLISECONDS)
    }

    private val linkChanged: () -> Unit = { emit(link.state()) }
    // What is reachable changes with the network. Playback and downloads aren't disturbed for it.
    private val networkChanged: () -> Unit = {
        runOnUiThread {
            if (!isDestroyed && ready && link.paired) {
                if (!downloading && !watching) refreshPc()
                syncPc()
            }
        }
    }
    private var linkError: String? = null

    /** A kinokoi://pair link. The UI shows it as a question, and nothing is contacted before the user agrees. */
    private fun openLink(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        val text = intent.dataString ?: return
        intent.data = null
        try {
            link.offer(text)
        } catch (e: BadLink) {
            if (ready) fileError(e.message!!) else linkError = e.message
        }
    }

    // The link goes from the clipboard straight to the parser, so the page never holds the code.
    private fun pasteLink() {
        val clip = getSystemService(ClipboardManager::class.java).primaryClip
        val text = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
        try {
            link.offer(text?.takeIf { it.length <= 8192 }.orEmpty())
        } catch (_: BadLink) {
            fileError("No valid pairing link on the clipboard. Copy the link from the PC and try again.")
        }
    }

    /** Google's scanner has its own screen, so the app needs no camera permission. */
    private fun scanLink() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        // Not tied to this activity: such listeners are dropped once the scanner covers it.
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { code ->
                try {
                    link.offer(code.rawValue.orEmpty())
                } catch (e: BadLink) { fileError(e.message!!) }
            }
            .addOnFailureListener { e ->
                Log.w("MainActivity", "Cannot scan: ${e.javaClass.simpleName}")
                fileError("Couldn’t open the scanner. Scan the code with the camera app, or paste the link.")
            }
    }

    private val sync by lazy {
        // Library work happens on its own thread, network work on the sync's.
        fun <T> onWorker(action: () -> T): T = try { worker.submit(action).get() }
            catch (e: java.util.concurrent.ExecutionException) { throw e.cause ?: e }
        NetworkSync(link::request,
            exchange = { pc -> onWorker { library.network.exchange(pc, pcLibrary).also { if (it.changed) snapshot() } } },
            accept = { sent, answer -> onWorker { if (library.network.accept(sent, answer, pcLibrary)) snapshot() } },
            report = { emit(JSONObject().put("type", "sync").put("state", it).put("at", System.currentTimeMillis())) })
    }

    private fun syncPc() { if (ready && link.paired) sync.start() }

    private fun refreshPc() = transfers.value.handle(JSONObject().put("action", "pc").put("quiet", true))

    private fun pair(id: Int) {
        val name = android.provider.Settings.Global.getString(contentResolver, "device_name")
            ?: "${Build.MANUFACTURER} ${Build.MODEL}"
        val device = runCatching { PairingLink.cleanName(name) }.getOrDefault("Android device")
        kotlin.concurrent.thread(name = "pair") {
            val replaced = link.pair(id, device) ?: return@thread
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                if (replaced) forgetPc()
                refreshPc()
            }
        }
    }

    private fun forgetPc() {
        transfers.value.forgetPc()
        enqueue { pcLibrary = null }
        sync.forget()
    }

    private fun emitUpdate() = emit(JSONObject().put("type", "update").put("version", updater.available).put("hidden", updater.hidden))

    // Only the bundled, read-only Vite output can reach the bridge.
    private inner class LocalAssets : WebViewClient() {
        // The notices link to source code and series to AniList. Those open in the browser, never in here.
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.hasGesture() && request.url.scheme == "https" && request.url.host in listOf("github.com", "anilist.co"))
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
            return true
        }
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
            val url = request.url
            val path = url.path.orEmpty().removePrefix("/")
            if (url.scheme == "https" && url.authority == "appassets.androidplatform.net" &&
                path.startsWith("cover/")) {
                artwork.open(path.removePrefix("cover/"))?.let {
                    return WebResourceResponse("image/jpeg", null, it)
                }
            }
            if (url.scheme == "https" && url.authority == "appassets.androidplatform.net" &&
                (path.startsWith("poster/") || path.startsWith("pc-poster/"))) {
                posters.open(path.substringAfter('/'), path.startsWith("pc-poster/"))?.let {
                    return WebResourceResponse("image/jpeg", null, it)
                }
            }
            val mime = when {
                path == "index.html" -> "text/html"
                path.startsWith("assets/") && path.endsWith(".js") -> "text/javascript"
                path.startsWith("assets/") && path.endsWith(".css") -> "text/css"
                else -> null
            }
            if (url.scheme == "https" && url.authority == "appassets.androidplatform.net" &&
                mime != null && !path.contains("..")) {
                runCatching { assets.open(path) }.getOrNull()?.let { return WebResourceResponse(mime, "UTF-8", it) }
            }
            return WebResourceResponse("text/plain", "UTF-8", 404, "Missing", emptyMap(), null)
        }
    }

    private var downloading = false
    private var watching = false

    private fun emit(data: JSONObject) {
        val json = data.toString()
        runOnUiThread {
            if (isDestroyed) return@runOnUiThread
            when (data.optString("type")) {
                "player" -> {
                    watching = !data.getBoolean("paused")
                    buttons.update(!watching, data.getDouble("position"), data.getDouble("duration"))
                    if (data.has("portrait")) turn(data.getBoolean("portrait"))
                }
                "transfer" -> downloading = data.has("active")
            }
            root.keepScreenOn = watching || downloading
            web.evaluateJavascript("window.receive?.($json)", null)
        }
    }

    private fun event(type: String) = emit(JSONObject().put("type", type))

    private fun guarded(action: () -> Unit) {
        try {
            action()
        } catch (e: Exception) {
            Log.e("AnimePlayer", "Operation failed", e)
            val id = requested
            val playing = id != null
            if (id != null) {
                if (streamId == null && (e is DriveLostException || runCatching { !library.reachable(id) }.getOrDefault(false))) {
                    driveLost(id)
                    drivesChanged()
                    return
                }
                requested = null
                runCatching { stopPlayback() }
                runOnUiThread { immersive(false) }
            }
            emit(JSONObject().put("type", "error").put("message", if (playing && streamId != null)
                "Couldn’t stream this episode. Check the PC connection or try Original quality with the latest desktop app."
                else if (playing)
                "Couldn’t play this file. Check storage access and try again."
                else "Couldn’t read this folder. Check access and add it again."))
        }
    }

    private fun enqueue(action: () -> Unit) {
        if (!worker.isShutdown) worker.execute { guarded(action) }
    }

    private var scanError: String? = null

    /** Leaves the player for the episode's series page. */
    private fun driveLost(id: String) {
        requested = null
        runCatching { stopPlayback() }.onFailure { Log.w("AnimePlayer", "Cannot stop playback", it) }
        runOnUiThread { immersive(false); release() }
        returnTo(id, "The drive was disconnected. Your progress is saved.")
    }

    private fun returnTo(id: String, message: String) =
        emit(JSONObject().put("type", "closed").put("id", id).put("message", message))

    // Names the episode on screen. It only survives when the whole app was killed during playback.
    private val marker by lazy { getSharedPreferences("playing", MODE_PRIVATE) }

    private fun recover() {
        val id = marker.getString("id", null) ?: return
        marker.edit().remove("id").apply()
        returnTo(id, if (library.reachable(id)) "Kinokoi stopped during playback. Your progress is saved."
            else "Kinokoi restarted because the drive was disconnected. Your progress is saved.")
    }

    /** Picks up drives that were plugged in and marks unplugged ones. */
    private fun drivesChanged() = enqueue {
        val added = library.reconnect()
        val playing = requested
        if (playing != null && streamId == null && !library.reachable(playing)) {
            driveLost(playing)
        }
        if (added.isNotEmpty()) rescan { library.scan(added) } else snapshot()
        if (transfers.isInitialized()) transfers.value.refreshStorage()
    }

    private val drives = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            drivesChanged()
            // The document provider can lag behind the mount broadcast.
            if (intent.action == Intent.ACTION_MEDIA_MOUNTED) root.postDelayed({ if (!isDestroyed) drivesChanged() }, 2000)
        }
    }

    private fun rescan(action: () -> Unit) {
        scanError = null
        emit(library.snapshot(artwork).put("scanning", true))
        try {
            action()
            pcLibrary?.let(library::updateCategories)
        } catch (e: LinkageError) {
            // A failed Kotlin static initializer bypasses Exception and would
            // otherwise disappear in the executor's unobserved Future.
            Log.e("AnimePlayer", "Cannot initialize scanner", e)
            scanError = "Scanner failed to start (${e.cause?.javaClass?.simpleName ?: e.javaClass.simpleName})."
        } catch (e: Exception) {
            Log.e("AnimePlayer", "Scan failed", e)
            val cause = (e as? Library.ScanException)?.failures?.firstOrNull()?.second ?: e
            scanError = "Scan incomplete (${cause.javaClass.simpleName}). Check folder access and rescan."
        }
        snapshot()
    }
    private fun snapshot(cachePosters: Boolean = false) {
        val data = library.snapshot(artwork).put("scanning", false).put("scanError", scanError)
        emit(data)
        if (cachePosters) posters.prefetch(data.getJSONArray("episodes"))
    }

    /** From play until the player closes, also while it shows an error. Only for the UI thread. */
    private var turning = false

    /** Turns the screen to the video's shape, whichever way up the device is held. */
    internal fun turn(portrait: Boolean) {
        if (!turning) return
        val wanted = if (portrait) ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT else ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        if (requestedOrientation != wanted) requestedOrientation = wanted
    }

    /** Most videos are wide, so don't wait for the first picture. The next episode keeps what the last one had. */
    internal fun hold() {
        turning = library.rotate
        if (turning && requestedOrientation == ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED) turn(false)
    }

    internal fun release() {
        turning = false
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }

    private fun immersive(enabled: Boolean) {
        if (isDestroyed) return
        if (Build.VERSION.SDK_INT >= 30) {
            val bars = WindowInsets.Type.systemBars()
            if (enabled) window.insetsController?.hide(bars) else window.insetsController?.show(bars)
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = if (enabled)
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_HIDE_NAVIGATION else View.SYSTEM_UI_FLAG_VISIBLE
        }
        artwork.suspended = enabled
        if (enabled) buttons.open() else buttons.shut()
        if (!enabled) {
            comeBack()
            if (transfers.isInitialized()) transfers.value.watch(null)
            audio.abandonAudioFocusRequest(focus)
            watching = false
            root.keepScreenOn = downloading
        }
    }

    private val transfers = lazy {
        Downloads(applicationContext, link, ::emit, onBrowse = { data ->
            enqueue {
                pcLibrary = data
                library.updateCategories(data)
                snapshot(cachePosters = true)
                syncPc()
            }
        }, restoreIndex = { items ->
            enqueue {
                library.restoreDownloads(items)
                snapshot()
            }
        }, index = { item, file ->
            enqueue {
                if (file != null) library.indexDownload(item, file)
                else library.unindexDownload(item.getString("id"))
                snapshot(cachePosters = file != null)
            }
        }, library = { library }, poster = { id, online -> posters.open(id, online)?.use { it.readBytes() } },
        indexSeries = { folder, doc, name ->
            enqueue {
                library.scanSeries(folder, doc, name)
                pcLibrary?.let(library::updateCategories)
                snapshot(cachePosters = true)
            }
        })
    }

    private val updater by lazy { Updater(this, ::emitUpdate) }

    private var initialVolume = 0

    private var grantTree: android.net.Uri? = null

    private fun fileError(text: String) = emit(JSONObject().put("type", "error").put("message", text))

    private fun dispatch(message: JSONObject) {
        when (val action = message.getString("action")) {
            "ready" -> {
                transfers.value.restore()
                ready = true
                enqueue { recover() }
                drivesChanged()
                emit(link.state())
                linkError?.let(::fileError)
                linkError = null
                if (link.paired) refreshPc()
                emitUpdate()
                updater.checkQuietly()
            }
            "pasteLink" -> pasteLink()
            "scanLink" -> scanLink()
            "pair" -> pair(message.getInt("id"))
            "dismissPair" -> link.dismiss(message.getInt("id"))
            "unpair" -> try {
                link.unpair()
                forgetPc()
            } catch (e: IllegalStateException) { fileError(e.message!!) }
            "hideUpdate" -> updater.hide()
            "pc" -> {
                link.restart(onlyRelay = true)
                transfers.value.handle(message)
            }
            "removal", "analysis", "download", "stopDownloads", "moveDownloads", "removeDownload", "removePartial", "storage", "destination", "skipWatched", "smart", "recent", "clearQueue" -> transfers.value.handle(message)
            "score" -> {
                val id = message.getString("id")
                val change = if (message.has("score")) message.getDouble("score") else null
                scores.execute {
                    val answer = score(id, change) { link.request(it) }
                    runOnUiThread { if (!isDestroyed) emit(answer) }
                }
            }
            "streaming" -> enqueue {
                val store = Streaming.get(applicationContext)
                store.configure(message)
                emit(store.state())
            }
            "autoSkip" -> enqueue {
                library.setAutoSkip(message.getBoolean("enabled"))
                snapshot()
            }
            "dimAway" -> enqueue {
                library.setDimAway(message.getBoolean("enabled"))
                snapshot()
            }
            "rotate" -> enqueue {
                library.setRotate(message.getBoolean("enabled"))
                snapshot()
            }
            "screenOff" -> enqueue {
                library.setScreenOff(message.getBoolean("enabled"))
                snapshot()
            }
            "skip" -> enqueue {
                library.setSkip(message.getInt("seconds"))
                snapshot()
            }
            "sort" -> enqueue { library.setSort(message.getString("value")) }
            "flat" -> enqueue { library.setFlat(message.getString("sort"), message.getBoolean("enabled")) }
            "syncProgress" -> enqueue {
                val messageText = try {
                    emit(JSONObject().put("type", "syncResult").put("message", "Syncing progress…"))
                    val count = library.syncProgress(message.getString("folder"))
                    "Synced progress and categories for $count episodes."
                } catch (e: Exception) { "Sync failed. ${e.message.orEmpty()}" }
                emit(JSONObject().put("type", "syncResult").put("message", messageText))
                snapshot()
            }
            "assignCategory" -> enqueue {
                library.assign(message.getString("series"), message.getString("category"))
                snapshot()
                syncPc()
            }
            "update" -> updater.check()
            "addFolder" -> startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION), 1)
            "grantFolder" -> enqueue {
                val tree = if (message.has("folder")) library.tree(message.getString("folder"))!!.uri
                    else library.originalTree(message.getString("id"))
                runOnUiThread {
                    grantTree = tree
                    startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                        .putExtra(DocumentsContract.EXTRA_INITIAL_URI,
                            DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree)))
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION), 2)
                }
            }
            "deleteOriginals" -> enqueue {
                val ids = message.getJSONArray("ids")
                var failed = 0
                for (i in 0 until ids.length()) {
                    try {
                        library.deleteOriginal(ids.getString(i))
                    } catch (_: Exception) { failed++ }
                }
                snapshot()
                if (failed > 0) fileError("Couldn’t remove $failed local file(s). Check access and rescan.")
            }
            "deleteOriginal" -> enqueue {
                try {
                    library.deleteOriginal(message.getString("id"))
                } catch (e: Exception) {
                    Log.w("AnimePlayer", "Document deletion failed", e)
                    fileError("Couldn’t delete this video. Check folder permissions and rescan.")
                }
                snapshot()
            }
            "scan" -> enqueue { rescan { library.scan() }; transfers.value.refreshStorage() }
            "forget" -> enqueue { library.forget(message.getString("id")); scanError = null; snapshot(); transfers.value.refreshStorage() }
            "play" -> {
                immersive(true)
                buttons.describe(message.optString("title"), message.optString("series"))
                hold()
                transfers.value.watch(message.optString("pcSeries").ifBlank { null }?.let { Watching(it, message.optString("pc").ifBlank { null }) })
                val granted = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                enqueue {
                    val previous = playback
                    playback = null
                    requested = message.getString("id")
                    nextStream = message.optString("nextStream").ifBlank { null }
                    original = message.optBoolean("original")
                    nextOriginal = message.optBoolean("nextOriginal")
                    streamId = message.optString("stream").ifBlank { null }
                    // Continues from the PC's position when that is newer than this device's.
                    requestedStart = message.optDouble("start").takeIf { it.isFinite() && it >= 0 }
                    startPaused = !granted || message.optBoolean("paused")
                    try { attach(previous) } finally { previous?.close() }
                    if (previous != null) syncPc()
                }
            }
            "close" -> {
                immersive(false)
                release()
                enqueue {
                    requested = null
                    stopPlayback()
                    emit(Streaming.get(applicationContext).state())
                    event("closed")
                    snapshot()
                    syncPc()
                }
            }
            "volume" -> {
                val stream = AudioManager.STREAM_MUSIC
                if (message.optBoolean("begin")) initialVolume = audio.getStreamVolume(stream)
                val max = audio.getStreamMaxVolume(stream)
                val level = (initialVolume + kotlin.math.round(message.getDouble("delta") * max).toInt()).coerceIn(0, max)
                if (level != audio.getStreamVolume(stream)) {
                    runCatching { audio.setStreamVolume(stream, level, AudioManager.FLAG_SHOW_UI) }
                        .onFailure { Log.w("AnimePlayer", "Cannot change volume", it) }
                }
            }
            "toggle", "seek", "preview", "fast", "fit", "track" -> {
                if (action == "toggle" || (action == "fast" && message.getBoolean("enabled"))) audio.requestAudioFocus(focus)
                enqueue { playback?.control(message) }
            }
            "exit" -> finish()
        }
    }

    @Deprecated("Legacy folder picker result")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 2) {
            val expected = grantTree
            grantTree = null
            if (resultCode != RESULT_OK) return
            val selected = data?.data
            if (selected == null || selected != expected) {
                fileError("Select the same library folder to allow changes.")
                return
            }
            enqueue {
                try {
                    contentResolver.takePersistableUriPermission(selected,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                } catch (_: SecurityException) {
                    fileError("Android didn’t grant write access to this folder.")
                }
                transfers.value.refreshStorage()
                snapshot()
            }
            return
        }
        if (requestCode != 1 || resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        enqueue {
            try {
                contentResolver.takePersistableUriPermission(uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            } catch (_: SecurityException) {
                contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            rescan { library.add(uri) }
            transfers.value.refreshStorage()
        }
    }

    private fun attach(previous: Playback? = null) {
        val surface = screen?.takeIf { it.isValid }
        // With the screen off, the next episode takes over an engine that already plays without one.
        if (surface == null && previous?.hidden != true) return
        val id = requested ?: return
        val current = playback
        if (current != null) surface?.let { current.show(it, width, height) }
        else {
            fun item(source: String): JSONObject? {
                val files = pcLibrary?.optJSONArray("files") ?: return null
                return (0 until files.length()).asSequence().map { files.getJSONObject(it) }.firstOrNull { it.getString("id") == source }
            }
            val remote = streamId?.let { checkNotNull(item(it)) }
            val session = Playback(applicationContext, library, id, requestedStart, ::emit, remote, nextStream?.let(::item), original, nextOriginal)
            requestedStart = null
            playback = session
            marker.edit().putString("id", id).apply()
            try {
                session.open(surface, width, height, startPaused, previous)
                follow(session)
            } catch (e: LinkageError) {
                throw IllegalStateException("Cannot load ARM64 player libraries", e)
            }
        }
    }
    private fun stopPlayback() {
        val session = playback
        playback = null
        if (session != null) marker.edit().remove("id").apply()
        session?.close()
    }
    override fun surfaceCreated(holder: SurfaceHolder) = Unit
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, w: Int, h: Int) {
        val surface = holder.surface
        enqueue {
            screen = surface
            width = w
            height = h
            attach()
        }
    }
    override fun surfaceDestroyed(holder: SurfaceHolder) {
        enqueue {
            screen = null
            if (playback?.hidden != true) suspendPlayback()
        }
    }

    @Deprecated("Legacy Android back")
    override fun onBackPressed() = event("back")

    // Broadcasts only arrive while running. Catch up after returning, for example from a file manager.
    @Volatile private var ready = false
    override fun onStart() {
        super.onStart()
        started = true
        buttons.visible(true)
        if (ready) {
            drivesChanged()
            syncPc()
        }
    }

    override fun onPause() {
        if (!goAway()) enqueue(::rest)
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        comeBack()
        // The surface can have survived a short look away.
        enqueue { if (playback?.hidden == true) attach() }
    }

    override fun onStop() {
        started = false
        buttons.visible(away)
        super.onStop()
    }

    override fun onDestroy() {
        comeBack()
        buttons.close()
        // A new activity may already have taken over.
        if (link.listener === linkChanged) link.listener = null
        if (link.onNetwork === networkChanged) link.onNetwork = null
        if (transfers.isInitialized()) transfers.value.close()
        sync.close()
        scores.shutdown()
        unregisterReceiver(noisy)
        unregisterReceiver(drives)
        audio.abandonAudioFocusRequest(focus)
        enqueue {
            stopPlayback()
            if (catalog.isInitialized()) library.close()
            if (wake.isHeld) wake.release()
        }
        worker.shutdown()
        root.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    private companion object {
        const val WAKE = 60_000L
        const val PATIENCE = 10 * 60_000L
    }
}
