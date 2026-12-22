package dev.anime.player

import android.app.Activity
import android.app.AlertDialog
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import javax.net.ssl.*
import kotlin.concurrent.thread

internal data class TestBuild(val code: Int, val version: String, val size: Int, val sha: String) {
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
}

internal object PrivateServer {
    val tls by lazy {
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(
            Base64.decode(BuildConfig.UPDATE_CERT, Base64.DEFAULT).inputStream())
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("development PC", cert)
        }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        trust.init(store)
        SSLContext.getInstance("TLS").apply { init(null, trust.trustManagers, null) }.socketFactory
    }

}

internal class TestUpdater(private val activity: Activity) {
    private var busy = false
    private fun fetch(path: String, limit: Int, output: java.io.OutputStream) {
        val connection = URL(BuildConfig.UPDATE_URL + path).openConnection() as HttpsURLConnection
        try {
            connection.sslSocketFactory = PrivateServer.tls
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 8000
            connection.readTimeout = 20000
            require(connection.responseCode == 200)
            connection.inputStream.use { input ->
                val buffer = ByteArray(65536)
                var total = 0
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    require(total <= limit)
                    output.write(buffer, 0, count)
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    private fun message(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    private fun <T> runTask(label: String, work: () -> T, done: (T) -> Unit) {
        if (busy) return
        busy = true
        val dialog = AlertDialog.Builder(activity).setMessage(label).setCancelable(false)
            .setNegativeButton("Hide", null).show()
        thread(name = "test-update") {
            val result = runCatching(work)
            activity.runOnUiThread {
                busy = false
                if (activity.isDestroyed || activity.isFinishing) return@runOnUiThread
                dialog.dismiss()
                result.onSuccess(done).onFailure {
                    android.util.Log.w("TestUpdater", "Update failed", it)
                    message("Update failed. Check Tailscale and the development PC, then retry.")
                }
            }
        }
    }

    fun check() {
        if (BuildConfig.UPDATE_URL.isEmpty()) return message("No test server configured.")
        runTask("Checking for updates…", {
            val bytes = java.io.ByteArrayOutputStream()
            fetch("/latest.json", 4096, bytes)
            val json = JSONObject(bytes.toString("UTF-8"))
            TestBuild(json.getInt("code"), json.getString("version"), json.getInt("size"), json.getString("sha256"))
        }) { build ->
            if (build.code <= BuildConfig.VERSION_CODE) {
                message("Anime Player ${BuildConfig.VERSION_NAME} is up to date.")
            } else {
                AlertDialog.Builder(activity).setTitle("Update Anime Player?")
                    .setMessage("${BuildConfig.VERSION_NAME} → ${build.version}  ·  ${(build.size + 1048575) / 1048576} MiB\n\nThe app closes to update. Open it again afterwards.")
                    .setNegativeButton("Later", null)
                    .setPositiveButton("Update") { _, _ -> download(build) }.show()
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun download(build: TestBuild) {
        val pm = activity.packageManager
        if (!pm.canRequestPackageInstalls()) {
            AlertDialog.Builder(activity).setMessage("Allow installs from Anime Player, then return and tap Check for updates again.")
                .setPositiveButton("Settings") { _, _ ->
                    launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
                }.setNegativeButton("Cancel", null).show()
            return
        }
        runTask("Downloading and verifying ${build.version}…", {
            val dir = File(activity.cacheDir, "updates").apply { mkdirs() }
            val apk = File(dir, "latest.apk")
            apk.outputStream().use { fetch("/latest.apk", build.size, it) }
            require(build.matches(apk))
            val flags = PackageManager.GET_SIGNATURES
            val installed = pm.getPackageInfo(activity.packageName, flags)
            val update = requireNotNull(pm.getPackageArchiveInfo(apk.path, flags))
            require(update.packageName == installed.packageName && update.versionCode == build.code &&
                update.versionName == build.version && update.versionCode > installed.versionCode)
            require(!installed.signatures.isNullOrEmpty() && installed.signatures.contentEquals(update.signatures))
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
                android.util.Log.w("TestUpdater", "Install failed: $status ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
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
