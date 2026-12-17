package dev.teleflock.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput
import kotlin.concurrent.thread
import org.json.JSONObject

/**
 * Receives notification buttons, inline replies and swipe-dismissals (explicit broadcasts, work
 * with the Activity destroyed) and forwards them to the Rust core over JNI, which answers /
 * prompts the agent, or marks the notification read. A button or reply waits for the core's
 * outcome, and the notification says how it went.
 */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val id = intent.getIntExtra(Notifications.EXTRA_ID, 0)
        val tag = intent.getStringExtra(Notifications.EXTRA_TAG) ?: return
        val hostId = intent.getStringExtra(Notifications.EXTRA_HOST) ?: return
        val notificationId = intent.getStringExtra(Notifications.EXTRA_NOTIFICATION) ?: return
        when (intent.action) {
            Notifications.ACTION_NOTIFICATION -> onAction(ctx.applicationContext, intent, id, tag, hostId, notificationId)
            Notifications.ACTION_DISMISSED -> {
                val json = JSONObject().put("hostId", hostId).put("notificationId", notificationId).toString()
                RustBridge.deliverDismissed(json)
                Notifications.syncGroupSummary(ctx, gone = tag to id)
            }
        }
    }

    private fun onAction(ctx: Context, intent: Intent, id: Int, tag: String, hostId: String, notificationId: String) {
        val actionId = intent.getStringExtra(Notifications.EXTRA_ACTION)
        val openUrl = intent.getStringExtra(Notifications.EXTRA_OPEN_URL)
        val reply = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(Notifications.KEY_REPLY)?.toString()?.trim()?.takeIf { it.isNotEmpty() }
        if (actionId == null && reply == null) {
            // Empty reply submitted: re-post nothing, just stop the spinner.
            Notifications.remove(ctx, tag, id)
            return
        }

        val json = JSONObject()
            .put("hostId", hostId)
            .put("notificationId", notificationId)
            .put("actionId", actionId ?: JSONObject.NULL)
            .put("reply", reply ?: JSONObject.NULL)
            .toString()
        // The core sends the answer while this broadcast stays open: Android keeps the process
        // running for it (a finished receiver's process may be frozen at once).
        val pending = goAsync()
        thread(name = "tf-notification-action") {
            try {
                val notice = ActionNotices.of(RustBridge.deliverAction(json, WAIT_MS), reply)
                // Both leave a newer notification of the same agent, posted meanwhile, alone.
                if (notice == null) Notifications.retract(ctx, tag, id, notificationId)
                else Notifications.showActionResult(ctx, id, tag, notificationId, notice, openUrl)
            } finally {
                pending.finish()
            }
        }
    }

    private companion object {
        /** How long a tap waits for the core's outcome before saying it is still being sent. */
        const val WAIT_MS = 9_000L
    }
}
