package dev.teleflock.android

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keep me posted: holds the process, and with it the in-process Rust core (its SSH links, the
 * embedded Tailscale node), at foreground-service priority while TeleFlock is in the background
 * or closed from recents. It does no work itself. Its notification is one quiet line that never
 * changes after the start; its Stop turns Keep me posted off through the core.
 *
 * Started and stopped by the core ([RustCalls]) and the tile ([KeepPostedTile]).
 */
class KeepPostedService : Service() {
    /** This instance is in the foreground (startForeground succeeded). */
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            // The core turns Keep me posted off and stops this service; without one, nothing would.
            KeepPostedSwitch.turnOff(RustBridge::keepPosted) { stop(this) }
            return START_NOT_STICKY
        }
        // A startForegroundService: Android crashes the app unless startForeground follows within
        // seconds, also when the service is stopped before that.
        if (!foreground) {
            try {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(this), TYPE)
                foreground = true
                running = true
            } catch (e: RuntimeException) {
                // Refused here after all (ForegroundServiceStartNotAllowedException, SecurityException
                // on Android 14+). Stopping is allowed now: the start no longer waits for it.
                Log.w(TAG, "Keep me posted: Android refused the foreground service", e)
            }
        }
        val keep = synchronized(lock) {
            starts--
            wanted
        } && foreground
        // Only if no newer start is on its way: that one decides again.
        if (!keep) stopSelfResult(startId)
        KeepPostedTile.refresh()
        // Not sticky: without the process the core is gone, and a restarted empty service is useless.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        KeepPostedTile.refresh()
        super.onDestroy()
    }

    /**
     * API 35+: only for time-limited service types, which remoteMessaging is not today. Android
     * crashes an app that ignores it.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    companion object {
        private const val TAG = "TeleFlock"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_STOP = "dev.teleflock.android.KEEP_POSTED_STOP"
        /** The notification's one line. */
        const val TEXT = "Keeping you posted · tap to open"
        private val TYPE = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING else 0

        /** The service is in the foreground in this process (what the tile shows). */
        @Volatile var running = false
            private set

        private val lock = Any()
        /** The last start or stop asked for the service to run. Guarded by [lock]. */
        private var wanted = false
        /** startForegroundService calls onStartCommand has not taken yet. Guarded by [lock]. */
        private var starts = 0

        /**
         * Starts the service; a running one stays as it is (its notification is not posted
         * again). false: Android refused, as it does while TeleFlock is in the background
         * (Android 12+), unless an exemption applies. Any thread.
         */
        fun start(ctx: Context): Boolean {
            synchronized(lock) {
                // In the foreground, and no stop on its way: nothing to ask Android for.
                if (running && wanted) return true
                wanted = true
                starts++
                return try {
                    ContextCompat.startForegroundService(ctx, Intent(ctx, KeepPostedService::class.java))
                    true
                } catch (e: IllegalStateException) { // ForegroundServiceStartNotAllowedException (31+)
                    starts--
                    false
                } catch (e: SecurityException) {
                    starts--
                    false
                }
            }
        }

        /** Stops the service. Any thread. */
        fun stop(ctx: Context): Unit = synchronized(lock) {
            wanted = false
            // A start still on its way must reach startForeground first (Android crashes an app
            // whose service stops before that): its onStartCommand stops the service then.
            if (starts == 0) ctx.stopService(Intent(ctx, KeepPostedService::class.java))
        }

        /**
         * One plain line on the `posted` channel (minimum importance, secret on the lock screen)
         * that opens the app, and Stop. Deferred explicitly: Android 12+ shows a foreground
         * service's notification only after ~10 s, but at once by default when it has an action.
         */
        private fun notification(ctx: Context): Notification {
            Notifications.ensureChannels(ctx)
            val stop = PendingIntent.getService(
                ctx, 0, Intent(ctx, KeepPostedService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE
            )
            return NotificationCompat.Builder(ctx, Notifications.CHANNEL_POSTED)
                .setSmallIcon(R.drawable.ic_stat_teleflock)
                .setColor(Notifications.COLOR_ACCENT)
                .setContentText(TEXT)
                .setContentIntent(Notifications.openAppIntent(ctx))
                .addAction(0, "Stop", stop)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                // Android 7 has no channels: the notification's own priority hides it the same way.
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setVisibility(NotificationCompat.VISIBILITY_SECRET)
                .setOngoing(true)
                .setShowWhen(false)
                .setSilent(true)
                .setLocalOnly(true)
                .build()
        }
    }
}
