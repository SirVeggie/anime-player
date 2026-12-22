package dev.anime.player

import android.app.Activity
import android.app.AlertDialog
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection
import kotlin.concurrent.thread

internal data class Update(val code: Int, val version: String, val size: Int, val sha: String) {
    init {
        require(code > 0 && version.matches(Regex("[0-9.]{1,32}")))
        require(size in 1..128*1024*1024 && sha.matches(Regex("[a-f0-9]{64}")))
    }

    fun matches(file: File): Boolean {
        if (file.length() != size.toLong()) return false
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(65536)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) } == sha
    }

    /** Whether the file is a newer build of this same app, signed with the same key. */
    @Suppress("DEPRECATION")
    fun replaces(installed: PackageInfo, file: PackageInfo): Boolean =
        file.packageName == installed.packageName && file.versionCode == code && file.versionName == version &&
            file.versionCode > installed.versionCode &&
            !installed.signatures.isNullOrEmpty() && installed.signatures.contentEquals(file.signatures)

    companion object {
        fun parse(text: String) = JSONObject(text)
            .let { Update(it.getInt("code"), it.getString("version"), it.getInt("size"), it.getString("sha256")) }
    }
}

/** Reads one file with normal certificate checks. A redirect counts as a failure, so no other host is ever asked. */
internal fun fetchPublic(url: String, limit: Int, output: OutputStream, prepare: (HttpsURLConnection) -> Unit = {}) {
    val connection = URL(url).openConnection() as HttpsURLConnection
    try {
        prepare(connection)
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.connectTimeout = 8000
        connection.readTimeout = 20000
        if (connection.responseCode != 200) throw IOException("Server returned ${connection.responseCode}")
        connection.inputStream.use { input ->
            val buffer = ByteArray(65536)
            var total = 0
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                total += count
                if (total > limit) throw IOException("File is larger than expected")
                output.write(buffer, 0, count)
            }
        }
    } finally {
        connection.disconnect()
    }
}

/** At most one check a day. A clock that was set back doesn't stop them. */
internal fun checkDue(now: Long, last: Long) = last > now || now - last >= 24 * 60 * 60 * 1000L

internal class Updater(private val activity: Activity, private val onChange: () -> Unit) {
    private var busy = false
    private val prefs = activity.getSharedPreferences("updates", Context.MODE_PRIVATE)

    /** A newer version that the last check found, unless the user closed the notice. */
    val available: String? get() = prefs.getString("version", null)?.takeIf { prefs.getInt("code", 0) > BuildConfig.VERSION_CODE }
    val hidden: Boolean get() = prefs.getInt("hidden", 0) >= prefs.getInt("code", 0)

    fun hide() {
        prefs.edit().putInt("hidden", prefs.getInt("code", 0)).apply()
        onChange()
    }

    private fun latest(): Update {
        val bytes = java.io.ByteArrayOutputStream()
        fetchPublic(BuildConfig.SITE + "/android/latest.json", 4096, bytes)
        return Update.parse(bytes.toString("UTF-8")).also {
            prefs.edit().putInt("code", it.code).putString("version", it.version).apply()
            activity.runOnUiThread(onChange)
        }
    }

    /** The check at startup never interrupts. It only leaves a notice. */
    fun checkQuietly() {
        val now = System.currentTimeMillis()
        if (!checkDue(now, prefs.getLong("checked", 0))) return
        // Being offline doesn't use up today's check.
        if (activity.getSystemService(ConnectivityManager::class.java)?.activeNetwork == null) return
        prefs.edit().putLong("checked", now).apply()
        thread(name = "update-check") {
            runCatching { latest() }.onFailure { android.util.Log.i("Updater", "No update information: ${it.javaClass.simpleName}") }
        }
    }

    private fun message(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    private fun <T> runTask(label: String, work: () -> T, done: (T) -> Unit) {
        if (busy) return
        busy = true
        val dialog = AlertDialog.Builder(activity).setMessage(label).setCancelable(false)
            .setNegativeButton("Hide", null).show()
        thread(name = "update") {
            val result = runCatching(work)
            activity.runOnUiThread {
                busy = false
                if (activity.isDestroyed || activity.isFinishing) return@runOnUiThread
                dialog.dismiss()
                result.onSuccess(done).onFailure {
                    android.util.Log.w("Updater", "Update failed", it)
                    message("The update didn’t work. Check your internet connection and try again later.")
                }
            }
        }
    }

    fun check() {
        runTask("Checking for updates…", ::latest) { build ->
            if (build.code <= BuildConfig.VERSION_CODE) {
                message("Kinokoi ${BuildConfig.VERSION_NAME} is up to date.")
            } else {
                AlertDialog.Builder(activity).setTitle("Update Kinokoi?")
                    .setMessage("${BuildConfig.VERSION_NAME} → ${build.version}  ·  ${(build.size + 1048575) / 1048576} MiB\n\nThe app closes to update. Open it again afterwards.")
                    .setNegativeButton("Later", null)
                    .setPositiveButton("Update") { _, _ -> download(build) }.show()
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun download(build: Update) {
        val pm = activity.packageManager
        if (!pm.canRequestPackageInstalls()) {
            AlertDialog.Builder(activity).setMessage("Allow installs from Kinokoi, then return and tap Check for updates again.")
                .setPositiveButton("Settings") { _, _ ->
                    launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
                }.setNegativeButton("Cancel", null).show()
            return
        }
        runTask("Downloading and verifying ${build.version}…", {
            val dir = File(activity.cacheDir, "updates").apply { mkdirs() }
            val apk = File(dir, "latest.apk")
            apk.outputStream().use { fetchPublic(BuildConfig.SITE + "/android/latest.apk", build.size, it) }
            require(build.matches(apk))
            val flags = PackageManager.GET_SIGNATURES
            val installed = pm.getPackageInfo(activity.packageName, flags)
            val update = requireNotNull(pm.getPackageArchiveInfo(apk.path, flags))
            require(build.replaces(installed, update))
            install(apk)
        }) {}
    }

    /** An app may update itself without a prompt since Android 12. Android still decides, and asks when it wants to. */
    private fun install(apk: File) {
        val context = activity.applicationContext
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(apk.length())
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, apk.length()).use { out ->
                    apk.inputStream().use { it.copyTo(out) }
                    session.fsync(out)
                }
                session.commit(result(context, id).intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            throw e
        }
    }

    private fun result(context: Context, session: Int): PendingIntent {
        val action = "${context.packageName}.UPDATE_RESULT.$session"
        val receiver = object : BroadcastReceiver() {
            @Suppress("DEPRECATION")
            override fun onReceive(c: Context, intent: Intent) {
                val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)?.let(::launch)
                    return
                }
                context.unregisterReceiver(this)
                if (status == PackageInstaller.STATUS_SUCCESS || status == PackageInstaller.STATUS_FAILURE_ABORTED) return
                android.util.Log.w("Updater", "Install failed: $status ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
                message("Android refused the update (code $status). Check Play Protect and Auto Blocker.")
            }
        }
        val filter = IntentFilter(action)
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else @Suppress("UnspecifiedRegisterReceiverFlag") context.registerReceiver(receiver, filter)
        // The installer fills in the status, so the intent has to be mutable.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        return PendingIntent.getBroadcast(context, session, Intent(action).setPackage(context.packageName), flags)
    }

    private fun launch(intent: Intent) {
        runCatching { activity.startActivity(intent) }.onFailure { message("Android blocked this action. Check installation settings.") }
    }
}
