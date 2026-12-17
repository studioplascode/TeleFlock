package dev.teleflock.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MicFormatTest {
    @Test
    fun recordsAt16kHzWhereThePhoneDoes() {
        val f = MicFormat.choose { 1_280 }!!
        assertEquals(16_000, f.rate)
        // At least 200 ms of 16-bit audio, whatever small minimum the phone names.
        assertEquals(6_400, f.bufferBytes)
        assertEquals(320, f.chunk)
        // A larger minimum is kept.
        assertEquals(16_384, MicFormat.choose { 16_384 }!!.bufferBytes)
    }

    @Test
    fun fallsBackTo48ThenTo441kHz() {
        // getMinBufferSize answers ERROR_BAD_VALUE (-2) or ERROR (-1) for a rate it can't record.
        val at48 = MicFormat.choose { rate -> if (rate == 16_000) -2 else 3_840 }!!
        assertEquals(48_000, at48.rate)
        assertEquals(960, at48.chunk)
        assertEquals(19_200, at48.bufferBytes)
        val at441 = MicFormat.choose { rate -> if (rate == 44_100) 3_528 else -1 }!!
        assertEquals(44_100, at441.rate)
        assertEquals(882, at441.chunk)
        assertNull(MicFormat.choose { 0 })
    }
}
