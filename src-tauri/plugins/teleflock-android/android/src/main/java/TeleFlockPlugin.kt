package dev.teleflock.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import app.tauri.PermissionState
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import app.tauri.plugin.PluginManager
import java.io.File
import java.security.MessageDigest

@InvokeArg
class KeepAliveArgs {
    var title: String = "TeleFlock"
    var text: String = "Connected"
}

@InvokeArg
class ButtonArg {
    lateinit var id: String
    lateinit var title: String
    var destructive: Boolean = false
}

@InvokeArg
class NotifyArgs {
    var id: Int = 0
    lateinit var tag: String
    lateinit var hostId: String
    lateinit var notificationId: String
    /** needs | finished | error | info */
    var category: String = "info"
    lateinit var title: String
    var body: String = ""
    var subText: String? = null
    var openUrl: String? = null
    var buttons: Array<ButtonArg> = arrayOf()
    var reply: Boolean = false
    var replyLabel: String? = null
    var silent: Boolean = false
    var sound: Boolean = true
    var `when`: Long = 0
}

@InvokeArg
class RetractArgs {
    var id: Int = 0
    lateinit var tag: String
    lateinit var notificationId: String
}

@InvokeArg
class HapticArgs {
    var kind: String = "tick"
}

@InvokeArg
class UrlArgs {
    lateinit var url: String
}

@InvokeArg
class PreviewArgs {
    /** The tunnel's address on this device (`http://127.0.0.1:<port>/`). */
    lateinit var url: String
    var title: String = "Preview"
    /** Second line under the title (`127.0.0.1:5173 → 127.0.0.1:49152`). */
    var subtitle: String? = null
}

@InvokeArg
class ShareImageArgs {
    /** File name the receiving app sees (`flock-wrapped-2026-10-26.png`). */
    lateinit var name: String
    /** The PNG, base64. */
    lateinit var data: String
    var text: String? = null
}

@InvokeArg
class StageFileArgs {
    /** The file's name, as Save offers it (`q3-report.pdf`). */
    lateinit var name: String
    /** The next piece of its bytes, base64. */
    lateinit var data: String
    /** The first piece: the file starts over. */
    var first: Boolean = false
}

@InvokeArg
class SaveFileArgs {
    /** A file staged with `stage_file`. */
    lateinit var name: String
    /** Its type, for the picker (`application/pdf`). */
    var mime: String = "application/octet-stream"
}

@InvokeArg
class InstallApkArgs {
    lateinit var path: String
    var openSettings: Boolean = true
}

@InvokeArg
class StartDictationArgs {
    /** Receives the session's events (see [Dictation]); its id names the session. */
    lateinit var channel: Channel
}

@InvokeArg
class DictationArgs {
    /** The session's channel id; 0 = whichever session runs. */
    var session: Long = 0
}

@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "postNotification"),
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "recordAudio"),
    ]
)
class TeleFlockPlugin(private val firstActivity: Activity) : Plugin(firstActivity) {
    /**
     * The activity in front. Tauri creates plugins once, with the process's first activity, but
     * the keep-alive service can keep the process running after that one is destroyed, and the
     * launcher's next activity takes over (permission prompts, settings screens, haptics).
     */
    private val activity: Activity
        get() = PluginManager.activity ?: firstActivity

    private val dictation = Dictation(firstActivity.applicationContext)

    override fun load(webView: WebView) {
        Notifications.ensureChannels(activity)
        watchNetwork(activity.applicationContext)
        // A share that launched the app cold.
        activity.intent?.let { if (Share.isShare(it)) acceptShare(it) }
    }

    override fun onNewIntent(intent: Intent) {
        if (Share.isShare(intent)) acceptShare(intent)
    }

    /** Reads the share, then tells the page (`share` event); the page takes it with `take_shares`. */
    private fun acceptShare(intent: Intent) {
        Share.accept(activity, intent) {
            activity.runOnUiThread { trigger("share", JSObject()) }
        }
    }

    /** Every share read so far (`{ shares: [{ id, text?, subject?, images: [{ mime, data, name? }], skipped? }] }`). */
    @Command
    fun takeShares(invoke: Invoke) {
        val r = JSObject()
        r.put("shares", Share.take())
        invoke.resolve(r)
    }

    override fun onPause(activity: AppCompatActivity) {
        // Leaving the front: keep what was said, then let go of the microphone.
        dictation.stop(0)
    }

    override fun onDestroy(activity: AppCompatActivity) {
        dictation.cancel(0)
    }

    // ── keep-alive ────────────────────────────────────────────────────────────────────────────

    @Command
    fun startKeepAlive(invoke: Invoke) {
        val a = invoke.parseArgs(KeepAliveArgs::class.java)
        try {
            KeepAliveService.start(activity, a.title, a.text)
            invoke.resolve()
        } catch (e: Exception) { // ForegroundServiceStartNotAllowedException (31+), SecurityException (34+)
            invoke.reject(e.message ?: "failed to start the foreground service", "FGS_START", e)
        }
    }

    @Command
    fun updateKeepAlive(invoke: Invoke) {
        val a = invoke.parseArgs(KeepAliveArgs::class.java)
        KeepAliveService.update(activity, a.title, a.text)
        invoke.resolve()
    }

    @Command
    fun stopKeepAlive(invoke: Invoke) {
        KeepAliveService.stop(activity)
        invoke.resolve()
    }

    // ── notifications ─────────────────────────────────────────────────────────────────────────

    @Command
    fun showNotification(invoke: Invoke) {
        Notifications.post(activity, invoke.parseArgs(NotifyArgs::class.java))
        invoke.resolve()
    }

    @Command
    fun retract(invoke: Invoke) {
        val a = invoke.parseArgs(RetractArgs::class.java)
        Notifications.retract(activity, a.tag, a.id, a.notificationId)
        invoke.resolve()
    }

    private fun notificationState(): String {
        if (Build.VERSION.SDK_INT < 33) {
            return if (NotificationManagerCompat.from(activity).areNotificationsEnabled()) "granted" else "denied"
        }
        val state = getPermissionState("postNotification") ?: PermissionState.PROMPT
        if (state == PermissionState.GRANTED && !NotificationManagerCompat.from(activity).areNotificationsEnabled()) {
            return "denied" // granted at runtime but switched off in system settings
        }
        return state.toString()
    }

    private fun resolveNotificationState(invoke: Invoke) {
        val r = JSObject()
        r.put("postNotification", notificationState())
        invoke.resolve(r)
    }

    @Command
    fun notificationPermission(invoke: Invoke) = resolveNotificationState(invoke)

    @Command
    fun requestNotificationPermission(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("postNotification") != PermissionState.GRANTED) {
            requestPermissionForAlias("postNotification", invoke, "notificationPermissionResult")
            return
        }
        if (!NotificationManagerCompat.from(activity).areNotificationsEnabled()) {
            // Denied permanently or disabled in settings: the only way back is the settings screen.
            openNotificationSettings()
        }
        resolveNotificationState(invoke)
    }

    @PermissionCallback
    fun notificationPermissionResult(invoke: Invoke) = resolveNotificationState(invoke)

    private fun openNotificationSettings() {
        val i = if (Build.VERSION.SDK_INT >= 26) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(Uri.parse("package:" + activity.packageName))
        }
        try {
            activity.startActivity(i)
        } catch (_: ActivityNotFoundException) {
        }
    }

    // ── microphone + dictation ────────────────────────────────────────────────────────────────

    private fun resolveMicrophoneState(invoke: Invoke) {
        val r = JSObject()
        r.put("recordAudio", (getPermissionState("recordAudio") ?: PermissionState.PROMPT).toString())
        invoke.resolve(r)
    }

    /**
     * Shows the system prompt unless RECORD_AUDIO is granted and resolves `{ recordAudio }` once
     * the user answered: `prompt-with-rationale` = denied, asking again shows the prompt again;
     * `denied` = denied for good, only the app's settings screen ([openAppSettings]) grants it now.
     */
    @Command
    fun requestMicrophonePermission(invoke: Invoke) {
        if (getPermissionState("recordAudio") == PermissionState.GRANTED) {
            resolveMicrophoneState(invoke)
            return
        }
        // Also when Tauri remembers `denied`: it records a dismissed prompt the same way, and a
        // real permanent denial comes back at once, without a dialog.
        requestPermissionForAlias("recordAudio", invoke, "microphonePermissionResult")
    }

    @PermissionCallback
    fun microphonePermissionResult(invoke: Invoke) = resolveMicrophoneState(invoke)

    /**
     * `{ recordAudio }` as [requestMicrophonePermission] answers it, without asking: the page checks
     * again when it comes back to the front, so a grant in Android's settings counts at once.
     */
    @Command
    fun microphonePermission(invoke: Invoke) = resolveMicrophoneState(invoke)

    /** The app's page in Android's settings (permissions, notifications, battery). */
    @Command
    fun openAppSettings(invoke: Invoke) {
        try {
            activity.startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(Uri.parse("package:" + activity.packageName))
            )
            invoke.resolve()
        } catch (e: ActivityNotFoundException) {
            invoke.reject("couldn't open TeleFlock's settings", "NO_HANDLER", e)
        }
    }

    @Command
    fun dictationAvailable(invoke: Invoke) {
        val r = JSObject()
        r.put("available", dictation.available())
        invoke.resolve(r)
    }

    /** Starts a [Dictation] session reporting to the `channel` argument. Needs RECORD_AUDIO. */
    @Command
    fun startDictation(invoke: Invoke) {
        val a = invoke.parseArgs(StartDictationArgs::class.java)
        if (getPermissionState("recordAudio") != PermissionState.GRANTED) {
            invoke.reject("Microphone permission denied", "PERMISSION")
            return
        }
        if (!dictation.available()) {
            invoke.reject("Speech recognition isn't available on this device", "UNAVAILABLE")
            return
        }
        try {
            dictation.start(a.channel)
            invoke.resolve()
        } catch (e: RuntimeException) {
            invoke.reject(e.message ?: "couldn't start speech recognition", "START_FAILED", e)
        }
    }

    /** Stops listening; the phrase being spoken still arrives before `end`. */
    @Command
    fun stopDictation(invoke: Invoke) {
        dictation.stop(invoke.parseArgs(DictationArgs::class.java).session)
        invoke.resolve()
    }

    @Command
    fun cancelDictation(invoke: Invoke) {
        dictation.cancel(invoke.parseArgs(DictationArgs::class.java).session)
        invoke.resolve()
    }

    // ── battery ───────────────────────────────────────────────────────────────────────────────

    @Command
    fun batteryStatus(invoke: Invoke) {
        val pm = activity.getSystemService(PowerManager::class.java)
        val r = JSObject()
        r.put("ignoringOptimizations", pm?.isIgnoringBatteryOptimizations(activity.packageName) ?: false)
        invoke.resolve(r)
    }

    @SuppressLint("BatteryLife")
    @Command
    fun requestIgnoreBatteryOptimizations(invoke: Invoke) {
        val direct = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
            .setData(Uri.parse("package:" + activity.packageName))
        try {
            activity.startActivity(direct)
        } catch (_: ActivityNotFoundException) {
            try {
                activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } catch (_: ActivityNotFoundException) {
            }
        }
        invoke.resolve()
    }

    // ── haptics ───────────────────────────────────────────────────────────────────────────────

    @Command
    fun haptic(invoke: Invoke) {
        val kind = invoke.parseArgs(HapticArgs::class.java).kind
        val constant = when (kind) {
            "tick" -> HapticFeedbackConstants.CLOCK_TICK
            "select", "selection" ->
                if (Build.VERSION.SDK_INT >= 27) HapticFeedbackConstants.TEXT_HANDLE_MOVE
                else HapticFeedbackConstants.CLOCK_TICK
            "light" -> HapticFeedbackConstants.KEYBOARD_TAP
            "medium" -> HapticFeedbackConstants.VIRTUAL_KEY
            "heavy" -> HapticFeedbackConstants.LONG_PRESS
            "success" ->
                if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM
                else HapticFeedbackConstants.VIRTUAL_KEY
            "warning", "error" ->
                if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT
                else HapticFeedbackConstants.LONG_PRESS
            else -> {
                invoke.reject("unknown haptic kind: $kind", "BAD_KIND")
                return
            }
        }
        activity.runOnUiThread {
            activity.window?.decorView?.performHapticFeedback(constant)
        }
        invoke.resolve()
    }

    // ── misc ──────────────────────────────────────────────────────────────────────────────────

    @Command
    fun deviceName(invoke: Invoke) {
        val name = (if (Build.VERSION.SDK_INT >= 25) Settings.Global.getString(activity.contentResolver, Settings.Global.DEVICE_NAME) else null)
            ?.takeIf { it.isNotBlank() }
            ?: listOf(Build.MANUFACTURER.replaceFirstChar { it.uppercase() }, Build.MODEL)
                .filter { it.isNotBlank() }.distinct().joinToString(" ")
        val r = JSObject()
        r.put("name", name)
        invoke.resolve(r)
    }

    @Command
    fun openUrl(invoke: Invoke) {
        val url = invoke.parseArgs(UrlArgs::class.java).url
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            invoke.resolve()
        } catch (e: ActivityNotFoundException) {
            invoke.reject("no app can open $url", "NO_HANDLER", e)
        }
    }

    /**
     * Shows a preview tunnel's page in [PreviewActivity], a window whose WebView has no IPC: in a
     * frame of the app's page, the page could act as the app. Loopback pages only
     * ([PreviewLinks.isLoopbackPage]); anything else is for the browser (`openUrl`).
     */
    @Command
    fun openPreview(invoke: Invoke) {
        val a = invoke.parseArgs(PreviewArgs::class.java)
        if (!PreviewLinks.isLoopbackPage(a.url)) {
            invoke.reject("not a preview address on this device: ${a.url}", "BAD_URL")
            return
        }
        try {
            activity.startActivity(PreviewActivity.intent(activity, a.url, a.title, a.subtitle))
            invoke.resolve()
        } catch (e: ActivityNotFoundException) {
            invoke.reject("couldn't open the preview", "NO_HANDLER", e)
        }
    }

    /**
     * Opens the system share sheet with a PNG the webview drew (the Flock Wrapped poster; Android's
     * WebView has no Web Share). Written to `<cache>/shared/<name>` (the last one only) and offered
     * read-only through the app's FileProvider (`res/xml/file_paths.xml` covers the cache dir).
     */
    @Command
    fun shareImage(invoke: Invoke) {
        val a = invoke.parseArgs(ShareImageArgs::class.java)
        try {
            val dir = File(activity.cacheDir, "shared").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }
            val name = a.name.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "image.png" }
            val file = File(dir, name)
            file.writeBytes(android.util.Base64.decode(a.data, android.util.Base64.DEFAULT))
            val uri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", file)
            val send = Intent(Intent.ACTION_SEND)
                .setType("image/png")
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            a.text?.takeIf { it.isNotBlank() }?.let { send.putExtra(Intent.EXTRA_TEXT, it) }
            // The share sheet previews the image from the clip data, with the same read grant.
            send.clipData = android.content.ClipData.newRawUri(name, uri)
            activity.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            invoke.resolve()
        } catch (e: Exception) { // bad base64, IllegalArgumentException (path outside the provider), ActivityNotFoundException
            invoke.reject(e.message ?: "couldn't share the image", "SHARE_FAILED", e)
        }
    }

    /** One piece of a file the page saves ([Saving]: Android's WebView has no downloads); `{ size }` staged so far. */
    @Command
    fun stageFile(invoke: Invoke) {
        val a = invoke.parseArgs(StageFileArgs::class.java)
        try {
            val size = Saving.stage(activity.cacheDir, a.name, android.util.Base64.decode(a.data, android.util.Base64.DEFAULT), a.first)
            val r = JSObject()
            r.put("size", size)
            invoke.resolve(r)
        } catch (e: Exception) { // bad base64, a full disk, a piece without its first
            invoke.reject(e.message ?: "couldn't keep the file", "SAVE_FAILED", e)
        }
    }

    /**
     * The system's "save as" for a staged file: the user picks where it goes, then it is written
     * there. `{ saved: true }` once written, `{ saved: false }` when the user backed out.
     */
    @Command
    fun saveFile(invoke: Invoke) {
        val a = invoke.parseArgs(SaveFileArgs::class.java)
        if (!Saving.staged(activity.cacheDir, a.name).isFile) {
            invoke.reject("${a.name} was not staged", "SAVE_FAILED")
            return
        }
        val pick = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(a.mime.ifBlank { "application/octet-stream" })
            .putExtra(Intent.EXTRA_TITLE, Saving.safeName(a.name))
        try {
            startActivityForResult(invoke, pick, "savePicked")
        } catch (e: ActivityNotFoundException) {
            invoke.reject("no app on this device saves files", "NO_HANDLER", e)
        }
    }

    @ActivityCallback
    fun savePicked(invoke: Invoke, result: ActivityResult) {
        val a = invoke.parseArgs(SaveFileArgs::class.java)
        val staged = Saving.staged(activity.cacheDir, a.name)
        val to = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || to == null) {
            staged.delete()
            val r = JSObject()
            r.put("saved", false)
            invoke.resolve(r)
            return
        }
        Saving.write(activity.contentResolver, staged, to) { failure ->
            if (failure == null) {
                val r = JSObject()
                r.put("saved", true)
                invoke.resolve(r)
            } else {
                invoke.reject(failure.message ?: "couldn't save the file", "SAVE_FAILED", Exception(failure))
            }
        }
    }

    // ── self-update ───────────────────────────────────────────────────────────────────────────

    /**
     * Opens the system installer for a verified APK in the cache dir (FileProvider authority
     * `<applicationId>.fileprovider`, declared by the app manifest with `res/xml/file_paths.xml`).
     * The archive must be this package, signed with exactly the installed app's certificates and
     * have a higher versionCode; otherwise it is deleted and the call rejects (`APK_REJECTED`).
     * Android 8+ needs the per-app "install unknown apps" grant first: without it, resolves
     * `needsPermission` (opening that settings screen when `openSettings`); Rust retries whenever
     * the app comes back to the front, without `openSettings`.
     */
    @Command
    fun installApk(invoke: Invoke) {
        val a = invoke.parseArgs(InstallApkArgs::class.java)
        val file = File(a.path)
        if (!file.isFile) {
            invoke.reject("update file missing: ${a.path}", "NOT_FOUND")
            return
        }
        val r = JSObject()
        // A retry only checks the grant: inspecting the archive blocks this (UI) thread for a
        // moment on every resume, and runs anyway once the grant is there.
        if (!a.openSettings && needsInstallGrant()) {
            r.put("status", "needsPermission")
            invoke.resolve(r)
            return
        }
        val rejected = try {
            apkRejectReason(file)
        } catch (e: Exception) {
            "the update can't be inspected: ${e.message}"
        }
        if (rejected != null) {
            file.delete()
            invoke.reject(rejected, "APK_REJECTED")
            return
        }
        if (needsInstallGrant()) {
            if (a.openSettings) {
                try {
                    activity.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.packageName))
                    )
                } catch (_: ActivityNotFoundException) {
                }
            }
            r.put("status", "needsPermission")
            invoke.resolve(r)
            return
        }
        try {
            val uri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", file)
            val i = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(i)
            r.put("status", "started")
            invoke.resolve(r)
        } catch (e: Exception) { // IllegalArgumentException (path outside the provider), ActivityNotFoundException
            invoke.reject(e.message ?: "couldn't open the package installer", "INSTALL_FAILED", e)
        }
    }

    private fun needsInstallGrant(): Boolean =
        Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()

    /** Why `apk` must not replace this app, or null when it may. */
    @Suppress("DEPRECATION")
    private fun apkRejectReason(apk: File): String? {
        val pm = activity.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val archive = pm.getPackageArchiveInfo(apk.path, flags) ?: return "the update is not a valid APK"
        if (archive.packageName != activity.packageName) {
            return "the update is for ${archive.packageName}, not ${activity.packageName}"
        }
        val installed = pm.getPackageInfo(activity.packageName, flags)
        val signers = signerDigests(archive)
        if (signers.isEmpty() || signers != signerDigests(installed)) {
            return "the update is not signed with TeleFlock's key"
        }
        val (next, current) = versionCode(archive) to versionCode(installed)
        if (next <= current) return "the update (versionCode $next) is not newer than this app ($current)"
        return null
    }

    /** SHA-256 (hex) of the package's signing certificates. */
    @Suppress("DEPRECATION")
    private fun signerDigests(p: PackageInfo): Set<String> {
        val certs: Array<out Signature?>? = if (Build.VERSION.SDK_INT >= 28) {
            val s = p.signingInfo ?: return emptySet()
            if (s.hasMultipleSigners()) s.apkContentsSigners else s.signingCertificateHistory
        } else {
            p.signatures
        }
        return certs.orEmpty().filterNotNull().map { sig ->
            MessageDigest.getInstance("SHA-256").digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    @Suppress("DEPRECATION")
    private fun versionCode(p: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else p.versionCode.toLong()

    companion object {
        @Volatile private var networkWatched = false

        /** Process-wide default-network watcher → Rust core reconnects immediately. */
        private fun watchNetwork(ctx: Context) {
            if (networkWatched || Build.VERSION.SDK_INT < 24) return
            val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return
            networkWatched = true
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                private var last: Network? = null
                override fun onAvailable(network: Network) {
                    if (network != last) {
                        last = network
                        RustBridge.networkChanged()
                    }
                }
                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    // VPN (Tailscale) coming up changes capabilities of the default network.
                    if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) && network != last) {
                        last = network
                        RustBridge.networkChanged()
                    }
                }
                override fun onLost(network: Network) {
                    if (network == last) last = null
                }
            })
        }
    }
}
