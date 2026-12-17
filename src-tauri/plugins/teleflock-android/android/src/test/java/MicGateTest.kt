package dev.teleflock.android

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class MicGateTest {
    private class Capture

    @Test
    fun nothingStartsBeforeTheActivityIsInFrontOrAfterItLeft() {
        val gate = MicGate<Capture>()
        // A process started without an activity (Keep me posted, a notification): off.
        assertFalse(gate.inFront)
        assertFalse(gate.publish(Capture()))
        assertNull(gate.running())
        gate.resumed()
        assertTrue(gate.inFront)
        assertNull(gate.paused())
        assertFalse(gate.inFront)
        assertFalse(gate.publish(Capture()))
        assertNull(gate.running())
    }

    /** A tap, then Home while the recorder opens: the pause comes between the check and the publish. */
    @Test
    fun aCaptureThatOpenedWhileTheAppLeftIsRefusedNotRecording() {
        val gate = MicGate<Capture>()
        gate.resumed()
        assertTrue(gate.inFront) // start() checked: in front
        assertNull(gate.paused()) // onPause: nothing published yet to stop
        assertFalse(gate.publish(Capture())) // the opened recorder must be released
        assertNull(gate.running())
        // Back in front, the next tap records.
        gate.resumed()
        val next = Capture()
        assertTrue(gate.publish(next))
        assertSame(next, gate.running())
    }

    @Test
    fun aPauseHandsBackThePublishedCaptureAndItsEndClearsIt() {
        val gate = MicGate<Capture>()
        gate.resumed()
        val first = Capture()
        assertTrue(gate.publish(first))
        assertSame(first, gate.paused())
        gate.resumed()
        val second = Capture()
        assertTrue(gate.publish(second))
        // The first one's reader ends late: the second stays the running one.
        gate.ended(first)
        assertSame(second, gate.running())
        gate.ended(second)
        assertNull(gate.running())
    }

    /** Starts and pauses on two threads: whatever the order, no capture is left running out of front. */
    @Test
    fun noCaptureStaysRunningOutOfFrontWhateverTheInterleaving() {
        repeat(2_000) {
            val gate = MicGate<Capture>()
            gate.resumed()
            val go = CountDownLatch(1)
            val stopped = AtomicBoolean(false)
            val capture = Capture()
            val starter = Thread {
                go.await()
                // Microphone.start: the check up front, the recorder opening, the publish.
                if (gate.inFront) gate.publish(capture)
            }
            val pauser = Thread {
                go.await()
                if (gate.paused() === capture) stopped.set(true)
            }
            starter.start()
            pauser.start()
            go.countDown()
            starter.join(TimeUnit.SECONDS.toMillis(5))
            pauser.join(TimeUnit.SECONDS.toMillis(5))
            assertFalse(gate.inFront)
            // Published before the pause: the pause stopped it. Else it never became the running one.
            assertEquals(stopped.get(), gate.running() === capture)
        }
    }
}
