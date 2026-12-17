package dev.teleflock.android

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Quick Settings tile "Keep me posted": on while [KeepPostedService] runs in this process. A
 * click turns Keep me posted off through the core, or on ([KeepPostedSwitch]): right away when
 * the core runs and Android lets the service start from the background, otherwise by opening the
 * app, which turns it on once its core is up ([isRequest]).
 *
 * Not an active tile (`ACTIVE_TILE`): Android binds it whenever Quick Settings shows it, so it
 * reads the real state every time. An active tile keeps the state it last sent, and would still
 * show "on" after the process died with the service; only that process could have corrected it.
 */
class KeepPostedTile : TileService() {
    override fun onStartListening() {
        listening = this
        show()
    }

    override fun onStopListening() {
        if (listening === this) listening = null
    }

    override fun onClick() {
        KeepPostedSwitch.toggle(
            running = KeepPostedService.running,
            core = RustBridge::keepPosted,
            start = { KeepPostedService.start(this) },
            stop = { KeepPostedService.stop(this) },
            openApp = ::openApp,
        )
    }

    private fun show() {
        val tile = qsTile ?: return
        tile.state = if (KeepPostedService.running) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.updateTile()
    }

    /** Opens TeleFlock (after unlocking) asking it to turn Keep me posted on. */
    @SuppressLint("StartActivityAndCollapseDeprecated") // the Intent overload runs below API 34 only, which has no other
    private fun openApp() {
        val intent = Notifications.launchIntent(this, null).putExtra(EXTRA_TURN_ON, token.issue())
        val open = Runnable {
            if (Build.VERSION.SDK_INT >= 34) {
                startActivityAndCollapse(
                    PendingIntent.getActivity(
                        this, REQUEST_CODE, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
                    )
                )
            } else {
                @Suppress("DEPRECATION") // the PendingIntent overload is API 34+
                startActivityAndCollapse(intent)
            }
        }
        if (isLocked) unlockAndRun(open) else open.run()
    }

    companion object {
        /** Launch-intent extra: turn Keep me posted on once the core is up. Holds [token]'s value. */
        private const val EXTRA_TURN_ON = "dev.teleflock.android.KEEP_POSTED_TOKEN"
        /** Its own PendingIntent: the notifications' plain launch intents must not pick up the extra. */
        private const val REQUEST_CODE = 0x7F10D

        /** The tile while Quick Settings shows it (main thread). */
        @Volatile private var listening: KeepPostedTile? = null

        /** Proves that a launch's request came from this tile ([isRequest]). */
        private val token = LaunchToken()

        /** The service started or stopped: shows it if Quick Settings is open (it reads the state when it opens anyway). */
        fun refresh() {
            listening?.show()
        }

        /**
         * [intent] asks the app to turn Keep me posted on: the tile opened it, with the token it
         * issued in this process. Not when Android relaunches it from recents, which repeats the
         * original intent. Anything else carrying the extra (an app, or a web page through an
         * `intent://` link: MainActivity is exported for `teleflock://` links) is ignored.
         */
        fun isRequest(intent: Intent): Boolean = token.redeem(
            intent.getStringExtra(EXTRA_TURN_ON),
            fromHistory = (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0,
        )
    }
}

/**
 * A random value held only in this process's memory, which the tile puts into its own launch
 * intent: whoever presents it was given it by the tile. Used up by the launch that presents it;
 * a value issued by a process that has since died matches nothing in the next one.
 */
internal class LaunchToken(private val random: SecureRandom = SecureRandom()) {
    private var current: String? = null

    /** The value for the tile's next launch (the same one until a launch uses it). */
    @Synchronized
    fun issue(): String = current ?: ByteArray(16).also(random::nextBytes)
        .joinToString("") { "%02x".format(it) }
        .also { current = it }

    /** [presented] is the value issued last, by a launch that is not a relaunch from recents. */
    @Synchronized
    fun redeem(presented: String?, fromHistory: Boolean): Boolean {
        val want = current ?: return false
        if (fromHistory || presented == null) return false
        if (!MessageDigest.isEqual(want.toByteArray(), presented.toByteArray())) return false
        current = null
        return true
    }
}
