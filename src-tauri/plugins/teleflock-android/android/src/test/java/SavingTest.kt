package dev.teleflock.android

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

class SavingTest {
    @Test
    fun namesAreFileNamesInsideTheStagingFolder() {
        assertEquals("q3-report-v2.html", Saving.safeName("q3-report-v2.html"))
        // A name is never a path: the page names files the agent named.
        assertEquals("passwd", Saving.safeName("../../etc/passwd"))
        assertEquals("evil.txt", Saving.safeName("C:\\Users\\x\\evil.txt"))
        assertEquals("a_b_.csv", Saving.safeName("a:b?.csv"))
        assertEquals("hidden", Saving.safeName(".hidden"))
        assertEquals("file", Saving.safeName(".."))
        assertEquals("file", Saving.safeName("  "))
        val cache = Files.createTempDirectory("saving").toFile()
        assertEquals(File(cache, "saving"), Saving.staged(cache, "../../x.pdf").parentFile)
    }

    @Test
    fun aFileIsStagedPieceByPieceAndStartsOverWithItsFirst() {
        val cache = Files.createTempDirectory("saving").toFile()
        assertEquals(3L, Saving.stage(cache, "a.bin", byteArrayOf(1, 2, 3), first = true))
        assertEquals(5L, Saving.stage(cache, "a.bin", byteArrayOf(4, 5), first = false))
        assertArrayEquals(byteArrayOf(1, 2, 3, 4, 5), Saving.staged(cache, "a.bin").readBytes())
        // Another file's first piece drops the file staged before it.
        assertEquals(1L, Saving.stage(cache, "b.bin", byteArrayOf(9), first = true))
        assertFalse(Saving.staged(cache, "a.bin").exists())
        assertEquals(1L, Saving.stage(cache, "b.bin", byteArrayOf(7), first = true))
        // A later piece of a file that was never started is refused.
        assertThrows(IllegalStateException::class.java) { Saving.stage(cache, "c.bin", byteArrayOf(1), first = false) }
    }
}
