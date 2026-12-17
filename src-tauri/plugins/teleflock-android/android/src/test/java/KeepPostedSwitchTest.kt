package dev.teleflock.android

import org.junit.Assert.assertEquals
import org.junit.Test

class KeepPostedSwitchTest {
    /** Records what a click did. [core]: a core runs; [allowed]: Android lets the service start. */
    private class World(val core: Boolean, val allowed: Boolean = true) {
        val did = mutableListOf<String>()

        fun click(running: Boolean) = KeepPostedSwitch.toggle(
            running,
            core = { on -> did += "core $on"; core },
            start = { did += "start"; allowed },
            stop = { did += "stop" },
            openApp = { did += "open app" },
        )
    }

    @Test
    fun onTurnsOffThroughTheCore() {
        val w = World(core = true)
        w.click(running = true)
        assertEquals(listOf("core false"), w.did)
    }

    @Test
    fun onWithoutACoreStopsTheServiceItself() {
        val w = World(core = false)
        w.click(running = true)
        assertEquals(listOf("core false", "stop"), w.did)
    }

    @Test
    fun offTurnsOnRightAwayWhenTheCoreRunsAndAndroidAllowsIt() {
        val w = World(core = true)
        w.click(running = false)
        assertEquals(listOf("core true", "start"), w.did)
    }

    @Test
    fun offOpensTheAppWhenAndroidRefusesTheStart() {
        val w = World(core = true, allowed = false)
        w.click(running = false)
        assertEquals(listOf("core true", "start", "open app"), w.did)
    }

    @Test
    fun offWithoutACoreOpensTheAppAndNeverStartsAnEmptyService() {
        val w = World(core = false)
        w.click(running = false)
        assertEquals(listOf("core true", "open app"), w.did)
    }
}
