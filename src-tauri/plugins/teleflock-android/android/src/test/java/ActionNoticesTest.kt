package dev.teleflock.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ActionNoticesTest {
    @Test
    fun aDeliveredButtonClearsItsNotificationAndADeliveredReplyConfirmsBriefly() {
        assertNull(ActionNotices.of(ActionOutcome.DELIVERED, reply = null))
        val sent = ActionNotices.of(ActionOutcome.DELIVERED, reply = "yes, go ahead")!!
        assertEquals("Sent", sent.title)
        assertEquals("yes, go ahead", sent.text)
        assertFalse(sent.error)
        assertTrue(sent.timeoutMs > 0)
    }

    @Test
    fun anAnswerThatDidNotArriveNeverPassesForSent() {
        for (outcome in listOf(ActionOutcome.FAILED, ActionOutcome.NOT_READY)) {
            val button = ActionNotices.of(outcome, reply = null)!!
            assertTrue(button.error)
            assertEquals(0L, button.timeoutMs)
            val reply = ActionNotices.of(outcome, reply = "stop")!!
            assertEquals("Not sent: open TeleFlock", reply.title)
            assertEquals("stop", reply.text)
            assertTrue(reply.error)
            assertEquals(0L, reply.timeoutMs)
        }
        assertEquals("TeleFlock is not connected", ActionNotices.of(ActionOutcome.NOT_READY, reply = null)!!.title)
    }

    @Test
    fun anAnswerStillOnItsWaySaysSoAndStays() {
        for (reply in listOf(null, "later")) {
            val notice = ActionNotices.of(ActionOutcome.PENDING, reply)!!
            assertTrue(notice.title, notice.title.startsWith("Still sending"))
            assertFalse(notice.error)
            assertEquals(0L, notice.timeoutMs)
        }
    }
}
