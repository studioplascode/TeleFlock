package dev.teleflock.android

/**
 * How a button or inline reply on one of our notifications ended, as the Rust core answers
 * [RustBridge.deliverAction] (the codes are `onNotificationAction`'s results in `src/android.rs`).
 */
internal enum class ActionOutcome(val code: Int) {
    /** No core in this process: the tap started it cold, or the app is not set up yet. */
    NOT_READY(0),
    /** The agent has it. */
    DELIVERED(1),
    /** The core could not hand it to the agent. */
    FAILED(2),
    /** No answer within the wait: it is still on its way. */
    PENDING(3);

    companion object {
        fun of(code: Int): ActionOutcome = values().first { it.code == code }
    }
}

/** The notification an action leaves behind: [title] over [text], styled as an error or not. */
internal data class ActionNotice(val title: String, val text: String, val error: Boolean, val timeoutMs: Long)

internal object ActionNotices {
    /**
     * What replaces the notification once [outcome] is known; null when it goes away (a button's
     * answer arrived). [reply]: the inline reply's text, null for a button. A reply always gets
     * a notice: Android keeps its field spinning until the notification is posted again.
     */
    fun of(outcome: ActionOutcome, reply: String?): ActionNotice? = if (reply != null) {
        when (outcome) {
            ActionOutcome.DELIVERED -> ActionNotice("Sent", reply, error = false, timeoutMs = 4_000)
            ActionOutcome.PENDING -> ActionNotice("Still sending: open TeleFlock to check", reply, error = false, timeoutMs = 0)
            ActionOutcome.FAILED, ActionOutcome.NOT_READY ->
                ActionNotice("Not sent: open TeleFlock", reply, error = true, timeoutMs = 0)
        }
    } else {
        when (outcome) {
            ActionOutcome.DELIVERED -> null
            ActionOutcome.PENDING -> ActionNotice("Still sending your answer", "Open TeleFlock to check", error = false, timeoutMs = 0)
            ActionOutcome.FAILED -> ActionNotice("Your answer was not sent", "Tap to open TeleFlock and answer there", error = true, timeoutMs = 0)
            ActionOutcome.NOT_READY -> ActionNotice("TeleFlock is not connected", "Tap to open and answer there", error = true, timeoutMs = 0)
        }
    }
}
