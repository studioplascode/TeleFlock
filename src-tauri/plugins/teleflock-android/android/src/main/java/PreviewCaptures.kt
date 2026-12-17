package dev.teleflock.android

import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject

/**
 * What a preview window captured for its agent ("Send what you see", [SendWhatYouSee]) until the
 * app's page takes it with `take_preview_captures`. One slot: a newer capture replaces one the
 * page has not taken yet. [onQueued] tells the page (the plugin's `previewCapture` event).
 */
internal object PreviewCaptures {
    /** Longest token `open_preview` takes (`BAD_TOKEN` beyond). */
    const val MAX_TOKEN = 512

    /** Runs after every capture queued (set by the plugin). */
    @Volatile
    var onQueued: (() -> Unit)? = null

    private var pending: JSObject? = null

    fun put(capture: JSObject) {
        synchronized(this) { pending = capture }
        onQueued?.invoke()
    }

    /** Hands over (and forgets) the capture waiting: none or one. */
    fun take(): JSArray = synchronized(this) {
        val out = JSArray()
        pending?.let { out.put(it) }
        pending = null
        out
    }
}
