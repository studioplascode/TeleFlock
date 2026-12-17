package dev.teleflock.android

import org.json.JSONException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class NotifyArgsTest {
    // As serde_json writes `Notify` (src/lib.rs): camelCase, `null` for a missing optional.
    private val needsYou = """
        {"id":1,"tag":"h1/agent-7","hostId":"h1","notificationId":"n-42","category":"needs",
         "title":"Approve rm -rf build?","body":"The agent wants to run a command","subText":"workstation",
         "openUrl":"teleflock://host/h1/agent/agent-7",
         "buttons":[{"id":"allow","title":"Allow","destructive":false},{"id":"deny","title":"Deny","destructive":true}],
         "reply":true,"replyLabel":"Reply","silent":false,"sound":true,"when":1765900000000}
    """

    @Test
    fun readsANotificationAsRustWritesIt() {
        assertEquals(
            NotifyArgs(
                id = 1,
                tag = "h1/agent-7",
                hostId = "h1",
                notificationId = "n-42",
                category = "needs",
                title = "Approve rm -rf build?",
                body = "The agent wants to run a command",
                subText = "workstation",
                openUrl = "teleflock://host/h1/agent/agent-7",
                buttons = listOf(ButtonArg("allow", "Allow", false), ButtonArg("deny", "Deny", true)),
                reply = true,
                replyLabel = "Reply",
                silent = false,
                sound = true,
                `when` = 1765900000000,
            ),
            NotifyArgs.parse(needsYou),
        )
    }

    @Test
    fun aMissingOptionalIsNullNotTheTextNull() {
        val a = NotifyArgs.parse(
            needsYou.replace("\"subText\":\"workstation\"", "\"subText\":null")
                .replace("\"replyLabel\":\"Reply\"", "\"replyLabel\":null")
        )
        assertNull(a.subText)
        assertNull(a.replyLabel)
    }

    @Test
    fun aNotificationWithoutWhatItNeedsIsRefused() {
        // Rust gets the error back instead of a notification nobody can act on.
        assertThrows(JSONException::class.java) { NotifyArgs.parse(needsYou.replace("\"hostId\":\"h1\",", "")) }
    }

    @Test
    fun readsARetraction() {
        assertEquals(
            RetractArgs(1, "h1/agent-7", "n-42"),
            RetractArgs.parse("""{"id":1,"tag":"h1/agent-7","notificationId":"n-42"}"""),
        )
    }
}
