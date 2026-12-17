package dev.teleflock.android

/**
 * Keep me posted's switch, free of Android so it can be tested. The tile and the notification's
 * Stop run it with the core ([RustBridge.keepPosted]: false when none runs in this process) and
 * the service ([KeepPostedService.start]: false when Android refuses to start it).
 */
internal object KeepPostedSwitch {
    /** A click on the tile: [running] is whether the service runs in this process. */
    fun toggle(
        running: Boolean,
        core: (on: Boolean) -> Boolean,
        start: () -> Boolean,
        stop: () -> Unit,
        openApp: () -> Unit,
    ) {
        if (running) {
            turnOff(core, stop)
            return
        }
        // The core saves the setting and starts the service itself, but starting it here, during
        // the click, is what Android may still allow with TeleFlock in the background. Without a
        // core the service would only keep an empty process alive: the app opens instead and
        // turns Keep me posted on once its core is up.
        if (!core(true) || !start()) openApp()
    }

    /** The core turns the setting off and stops the service; without a core, [stop] does. */
    fun turnOff(core: (on: Boolean) -> Boolean, stop: () -> Unit) {
        if (!core(false)) stop()
    }
}
