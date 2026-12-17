package dev.teleflock.android

import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner

/**
 * JNI bridge into the app's Rust cdylib (`libteleflock_lib.so`, loaded by Tauri's generated
 * `Rust` object when the first activity is created). Calls work with no Activity or WebView
 * alive. In a process started without an activity (a notification button, the tile) the library
 * is not loaded: calls answer that no core runs. The other direction, Rust into Kotlin, is
 * [RustCalls].
 */
object RustBridge {
    @JvmStatic private external fun onRegister(calls: Class<*>, context: Context)
    @JvmStatic private external fun onNotificationAction(json: String, waitMs: Long): Int
    @JvmStatic private external fun onNotificationDismissed(json: String): Boolean
    @JvmStatic private external fun onNetworkChanged(): Boolean
    @JvmStatic private external fun onActivityCreated(id: Int)
    @JvmStatic private external fun onActivityDestroyed(id: Int)
    @JvmStatic private external fun onActivityResumed(needsWindow: Boolean): Boolean
    @JvmStatic private external fun onActivityPaused()
    @JvmStatic private external fun onAppForeground(foreground: Boolean): Boolean
    @JvmStatic private external fun onAppClosed(): Boolean
    @JvmStatic private external fun onKeepPosted(on: Boolean): Boolean
    @JvmStatic private external fun onMicAudio(id: Long, data: ShortArray, len: Int, rate: Int)
    @JvmStatic private external fun onMicEnded(id: Long, error: String?)

    /** Main thread only. */
    private var registered = false

    /**
     * `MainActivity.onCreate`, after super (which loads the library), once per process: hands
     * Rust the application context and [RustCalls] for its calls into Kotlin (native threads
     * can't look up app classes), and starts reporting whether the app is in front. Tauri sets
     * the core up only after this returns.
     */
    fun register(ctx: Context) {
        if (registered) return
        registered = true
        onRegister(RustCalls::class.java, ctx.applicationContext)
        ProcessLifecycleOwner.get().lifecycle.addObserver(AppLifecycle)
    }

    /**
     * The app as a whole, any of its activities ([PreviewActivity] included), coming to the front
     * (ON_START) and leaving it (ON_STOP, 0.7 s after the last activity stopped: rotations don't
     * count). Without Keep me posted the core ends its connections a while after it left.
     */
    private object AppLifecycle : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) {
            onAppForeground(true)
        }

        override fun onStop(owner: LifecycleOwner) {
            onAppForeground(false)
        }
    }

    /**
     * A button or inline reply, from a worker thread: waits up to [waitMs] for the core to say
     * whether it reached the agent.
     */
    internal fun deliverAction(json: String, waitMs: Long): ActionOutcome = try {
        ActionOutcome.of(onNotificationAction(json, waitMs))
    } catch (_: UnsatisfiedLinkError) {
        ActionOutcome.NOT_READY
    }

    /**
     * The first [len] samples of [data] from [Microphone]'s capture [id] (mono 16-bit PCM at
     * [rate] Hz), on its reader thread. Captures only run while the library is loaded (Rust
     * starts them).
     */
    internal fun micAudio(id: Long, data: ShortArray, len: Int, rate: Int) {
        try {
            onMicAudio(id, data, len, rate)
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    /** [Microphone]'s capture [id] ended; [error]: why, when the recorder failed. */
    internal fun micEnded(id: Long, error: String?) {
        try {
            onMicEnded(id, error)
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    /** Best effort: a cold process has no app state to mark read. */
    fun deliverDismissed(json: String): Boolean = try {
        onNotificationDismissed(json)
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    fun networkChanged(): Boolean = try {
        onNetworkChanged()
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    /**
     * Asks the core to turn Keep me posted on or off (it saves the setting and starts or stops
     * [KeepPostedService]). false = no core runs in this process.
     */
    fun keepPosted(on: Boolean): Boolean = try {
        onKeepPosted(on)
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    /**
     * `MainActivity` lifecycle, keyed by `WryActivity.id`. Keep me posted's service can keep the
     * process (and the Rust core) running after its activity is destroyed; Rust must not reach
     * for plugins or windows then. Report creation after `super.onCreate` and destruction
     * before `super.onDestroy`, skipping configuration changes (the replacement keeps the id).
     */
    fun activityCreated(id: Int) {
        try {
            onActivityCreated(id)
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    fun activityDestroyed(id: Int) {
        try {
            onActivityDestroyed(id)
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    /**
     * `MainActivity` finished for good (swiped away from recents, Back at the root): the app was
     * closed, and its connections end at once unless Keep me posted is on.
     */
    fun appClosed() {
        try {
            onAppClosed()
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    /**
     * `MainActivity.onResume` (Tauri's own resume event never fires on Android). [needsWindow]:
     * the activity has no WebView. false = the core is not up (cold start: Tauri makes the window).
     */
    fun activityResumed(needsWindow: Boolean): Boolean {
        // The speech engine's microphone records only while this activity is in front.
        Microphone.resumed()
        return try {
            onActivityResumed(needsWindow)
        } catch (_: UnsatisfiedLinkError) {
            false
        }
    }

    /**
     * `MainActivity.onPause`: the activity left the front (Rust defers the update installer prompt);
     * the speech engine's microphone stops, and no capture starts until it is back.
     */
    fun activityPaused() {
        Microphone.paused()
        try {
            onActivityPaused()
        } catch (_: UnsatisfiedLinkError) {
        }
    }
}
