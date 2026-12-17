package dev.teleflock.android

import android.content.Context

/**
 * What the Rust core calls in Kotlin (`src/android.rs`): JNI static methods, given the application
 * context [RustBridge.register] handed to Rust, so they work with no Activity alive (Keep me
 * posted after TeleFlock was closed from recents). Called on the core's threads, not the main
 * thread. An exception reaches Rust as an error with its message.
 */
object RustCalls {
    /** Posts (or replaces) a notification: JSON of `Notify` ([NotifyArgs]). */
    @JvmStatic
    fun post(ctx: Context, json: String) {
        Notifications.post(ctx, NotifyArgs.parse(json))
    }

    /** Removes a notification that still shows what it showed ([RetractArgs]). */
    @JvmStatic
    fun retract(ctx: Context, json: String) {
        val a = RetractArgs.parse(json)
        Notifications.retract(ctx, a.tag, a.id, a.notificationId)
    }

    /** false: Android refused the start ([KeepPostedService.start]). */
    @JvmStatic
    fun startKeepPosted(ctx: Context): Boolean = KeepPostedService.start(ctx)

    @JvmStatic
    fun stopKeepPosted(ctx: Context) {
        KeepPostedService.stop(ctx)
    }

    /**
     * Starts the on-device speech engine's microphone capture [id] ([Microphone]): "" when it
     * records, else `permission:<why>`, `background:<why>` (TeleFlock isn't in front) or
     * `device:<why>`.
     */
    @JvmStatic
    fun startMic(ctx: Context, id: Long): String = Microphone.start(ctx, id)

    /** Stops capture [id]; its end comes back through [RustBridge.micEnded]. */
    @JvmStatic
    fun stopMic(ctx: Context, id: Long) {
        Microphone.stop(id)
    }
}
