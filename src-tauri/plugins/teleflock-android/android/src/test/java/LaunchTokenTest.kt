package dev.teleflock.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** What [KeepPostedTile.isRequest] accepts: only the tile's own launch turns Keep me posted on. */
class LaunchTokenTest {
    @Test
    fun aLaunchWithoutTheTilesValueDoesNothing() {
        val token = LaunchToken()
        // Nothing issued yet: no extra, the old boolean-style value, any guess.
        for (presented in listOf(null, "true", "", "00000000000000000000000000000000")) {
            assertFalse(presented.toString(), token.redeem(presented, fromHistory = false))
        }
        // The tile issued one; another app or page still can't present it.
        token.issue()
        for (presented in listOf(null, "true", "", "00000000000000000000000000000000")) {
            assertFalse(presented.toString(), token.redeem(presented, fromHistory = false))
        }
    }

    @Test
    fun theTilesLaunchWorksOnce() {
        val token = LaunchToken()
        val issued = token.issue()
        assertEquals("the same value until a launch uses it", issued, token.issue())
        assertTrue(token.redeem(issued, fromHistory = false))
        assertFalse("used up", token.redeem(issued, fromHistory = false))
        assertNotEquals("the next launch gets a new one", issued, token.issue())
    }

    @Test
    fun recentsRepeatingTheLaunchDoesNothing() {
        val token = LaunchToken()
        val issued = token.issue()
        assertFalse(token.redeem(issued, fromHistory = true))
        assertTrue("still there for the tile's own launch", token.redeem(issued, fromHistory = false))
    }

    @Test
    fun aValueFromAProcessThatDiedMatchesNothing() {
        val old = LaunchToken().issue()
        assertFalse("nothing issued in the new process", LaunchToken().redeem(old, fromHistory = false))
        val now = LaunchToken()
        val fresh = now.issue()
        assertNotEquals(old, fresh)
        assertFalse(now.redeem(old, fromHistory = false))
        assertTrue(now.redeem(fresh, fromHistory = false))
    }

    @Test
    fun valuesAre128RandomBits() {
        val issued = LaunchToken().issue()
        assertTrue(issued, Regex("[0-9a-f]{32}").matches(issued))
    }
}
