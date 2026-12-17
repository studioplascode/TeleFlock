package dev.teleflock.android

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Process

/**
 * The microphone of the on-device speech engine (tf-dictation's capture in the Android app; its
 * `mic.rs`): one `AudioRecord` at a time on the voice recognition source (tuned for recognition:
 * no noise suppression or echo cancellation that smear consonants), mono 16-bit PCM at 16 kHz
 * where the phone records it, else 48 or 44.1 kHz (Rust resamples). A thread of its own reads 20 ms
 * at a time and hands it to Rust ([RustBridge.micAudio]) under the capture id Rust chose, so a
 * stopped capture's last audio never reaches the next one. Rust starts and stops it
 * ([RustCalls.startMic], [RustCalls.stopMic]). Every capture's end is reported
 * ([RustBridge.micEnded]), with the reason when the recorder failed. cpal's AAudio backend is not
 * used: it needs Android 8, and the `libaaudio.so` it links would keep the app from starting on
 * Android 7.
 *
 * It records only while `MainActivity` is in front ([gate]): [resumed] and [paused] come from its
 * `onResume` and `onPause` ([RustBridge.activityResumed], [RustBridge.activityPaused]; the plugin's
 * `onPause` and `onDestroy` pause it too). A capture is refused while the app isn't in front, and
 * one that opened while the app left the screen (a tap, then Home, during the start) is published
 * under the same lock as the flag, or refused and released: it never records in the background,
 * where Android 7 and 8 show no microphone indicator.
 */
internal object Microphone {
    private val gate = MicGate<Capture>()

    /** `MainActivity` came to the front: captures may start. */
    fun resumed() = gate.resumed()

    /** The app left the front: the capture running stops, and none starts until [resumed]. */
    fun paused() {
        gate.paused()?.stop()
    }

    /**
     * Starts capture [id]; one still running stops first. "" when it records, else
     * `permission:<why>` (RECORD_AUDIO isn't granted), `background:<why>` (the app isn't in
     * front) or `device:<why>`. Any thread.
     */
    fun start(ctx: Context, id: Long): String {
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return "permission:TeleFlock may not use the microphone (RECORD_AUDIO)"
        }
        if (!gate.inFront) return "background:TeleFlock isn't in front"
        val format = MicFormat.choose { rate -> AudioRecord.getMinBufferSize(rate, CHANNEL, ENCODING) }
            ?: return "device:this phone records at none of 16, 48 or 44.1 kHz"
        gate.running()?.stop()
        val record = try {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, format.rate, CHANNEL, ENCODING, format.bufferBytes)
        } catch (e: SecurityException) {
            return "permission:${e.message ?: "RECORD_AUDIO was refused"}"
        } catch (e: IllegalArgumentException) {
            return "device:${e.message ?: "the recorder refused its settings"}"
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            return "device:the microphone didn't open (another app may be using it)"
        }
        try {
            record.startRecording()
        } catch (e: IllegalStateException) {
            record.release()
            return "device:${e.message ?: "the recorder didn't start"}"
        }
        if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            record.release()
            return "device:the microphone didn't start (another app may be using it)"
        }
        val capture = Capture(id, record, format)
        if (!gate.publish(capture)) {
            // The app left the front while the recorder opened: nothing may record now.
            release(record)
            return "background:TeleFlock left the front while the microphone opened"
        }
        capture.start()
        return ""
    }

    /** Stops capture [id] (none other); only signals it. Any thread, the capture's own included. */
    fun stop(id: Long) {
        gate.running()?.takeIf { it.id == id }?.stop()
    }

    private fun release(record: AudioRecord) {
        try {
            record.stop()
        } catch (_: IllegalStateException) {
        }
        record.release()
    }

    private const val CHANNEL = AudioFormat.CHANNEL_IN_MONO
    private const val ENCODING = AudioFormat.ENCODING_PCM_16BIT

    private class Capture(val id: Long, private val record: AudioRecord, private val format: MicFormat) {
        @Volatile private var stopping = false
        private val reader = Thread({ read() }, "tf-mic")

        fun start() = reader.start()

        /** Ends the read loop; `stop()` also wakes a read that waits for audio. */
        fun stop() {
            if (stopping) return
            stopping = true
            try {
                record.stop()
            } catch (_: IllegalStateException) {
            }
        }

        private fun read() {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
            val buf = ShortArray(format.chunk)
            var error: String? = null
            while (!stopping) {
                val n = record.read(buf, 0, buf.size)
                if (n > 0) {
                    RustBridge.micAudio(id, buf, n, format.rate)
                } else if (n < 0) {
                    if (!stopping) error = "the recorder failed (${MicFormat.readError(n)})"
                    break
                }
            }
            release(record)
            gate.ended(this)
            RustBridge.micEnded(id, error)
        }
    }
}

/**
 * Whether [Microphone] may record, and the capture it records with. The flag and the capture share
 * one lock: [paused] turns the flag off and hands back the capture to stop in one step, and
 * [publish] makes a capture the running one only while the flag is on, so a capture can never be
 * running while the app is out of front, however a start and a pause interleave. Off until the
 * first [resumed] (`MainActivity.onResume`, which runs before anything on its page can start one).
 */
internal class MicGate<C : Any> {
    private val lock = Any()
    private var front = false
    private var running: C? = null

    val inFront: Boolean get() = synchronized(lock) { front }

    fun resumed() = synchronized(lock) { front = true }

    /** The flag off; the capture running, which the caller stops. */
    fun paused(): C? = synchronized(lock) {
        front = false
        running
    }

    /** [capture] becomes the running one, unless the app is out of front: false, release it. */
    fun publish(capture: C): Boolean = synchronized(lock) {
        if (front) running = capture
        front
    }

    fun running(): C? = synchronized(lock) { running }

    /** [capture] ended; a later one stays the running one. */
    fun ended(capture: C) = synchronized(lock) {
        if (running === capture) running = null
    }
}

/** How [Microphone] records: the rate and the recorder's buffer, in bytes. */
internal data class MicFormat(val rate: Int, val bufferBytes: Int) {
    /** Samples per read: 20 ms. */
    val chunk: Int get() = rate / 50

    companion object {
        /** 16 kHz is what the engine hears; every phone records 48 or 44.1 kHz. */
        val RATES = intArrayOf(16_000, 48_000, 44_100)

        /**
         * The first of [RATES] the phone records ([minBufferSize]: `AudioRecord.getMinBufferSize`,
         * an error below 1), with room for 200 ms of audio at least: a slow turn of the reader
         * (a garbage collection, the JNI call) never overruns the recorder.
         */
        fun choose(minBufferSize: (Int) -> Int): MicFormat? {
            for (rate in RATES) {
                val min = minBufferSize(rate)
                if (min > 0) return MicFormat(rate, maxOf(min, rate / 5 * 2))
            }
            return null
        }

        /** `AudioRecord.read`'s error codes, for the message. */
        fun readError(code: Int): String = when (code) {
            AudioRecord.ERROR_INVALID_OPERATION -> "not recording"
            AudioRecord.ERROR_BAD_VALUE -> "bad value"
            AudioRecord.ERROR_DEAD_OBJECT -> "the audio service restarted"
            else -> "error $code"
        }
    }
}
