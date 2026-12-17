package dev.teleflock.android

import org.json.JSONObject

/** One action button of a [NotifyArgs]. */
data class ButtonArg(val id: String, val title: String, val destructive: Boolean)

/**
 * A notification to post: `Notify` in the plugin's `src/lib.rs`, as Rust serializes it for
 * [RustCalls.post] (camelCase, `null` for a missing optional). `(tag, id)` is the Android
 * identity: posting the same pair again replaces the notification.
 */
data class NotifyArgs(
    val id: Int,
    val tag: String,
    val hostId: String,
    val notificationId: String,
    /** needs | finished | error | info */
    val category: String,
    val title: String,
    val body: String,
    val subText: String?,
    /** Deep link opened when the body is tapped. */
    val openUrl: String,
    val buttons: List<ButtonArg>,
    val reply: Boolean,
    val replyLabel: String?,
    val silent: Boolean,
    val sound: Boolean,
    val `when`: Long,
) {
    companion object {
        fun parse(json: String): NotifyArgs {
            val o = JSONObject(json)
            val buttons = o.getJSONArray("buttons")
            return NotifyArgs(
                id = o.getInt("id"),
                tag = o.getString("tag"),
                hostId = o.getString("hostId"),
                notificationId = o.getString("notificationId"),
                category = o.getString("category"),
                title = o.getString("title"),
                body = o.getString("body"),
                subText = o.stringOrNull("subText"),
                openUrl = o.getString("openUrl"),
                buttons = (0 until buttons.length()).map { i ->
                    val b = buttons.getJSONObject(i)
                    ButtonArg(b.getString("id"), b.getString("title"), b.getBoolean("destructive"))
                },
                reply = o.getBoolean("reply"),
                replyLabel = o.stringOrNull("replyLabel"),
                silent = o.getBoolean("silent"),
                sound = o.getBoolean("sound"),
                `when` = o.getLong("when"),
            )
        }
    }
}

/** What [RustCalls.retract] removes: the notification `(tag, id)` while it shows [notificationId]. */
data class RetractArgs(val id: Int, val tag: String, val notificationId: String) {
    companion object {
        fun parse(json: String): RetractArgs {
            val o = JSONObject(json)
            return RetractArgs(o.getInt("id"), o.getString("tag"), o.getString("notificationId"))
        }
    }
}

/**
 * A nullable string. Android's `optString` turns JSON `null` into the text "null", and its
 * `getString` coerces any value: [JSONObject.isNull] covers both a missing name and `null`.
 */
private fun JSONObject.stringOrNull(name: String): String? = if (isNull(name)) null else getString(name)
