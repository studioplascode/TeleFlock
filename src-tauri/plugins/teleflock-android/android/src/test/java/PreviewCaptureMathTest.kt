package dev.teleflock.android

import dev.teleflock.android.PreviewCaptureMath.Box
import dev.teleflock.android.PreviewCaptureMath.Format
import dev.teleflock.android.PreviewCaptureMath.Region
import dev.teleflock.android.PreviewCaptureMath.Whole
import org.junit.Assert.assertEquals
import org.junit.Test

class PreviewCaptureMathTest {
    // A 1080 × 2000 px WebView at density 2.625: a slop of 8 dp (21 px), regions of 24 dp (63 px) at least.
    private val density = 2.625f

    private fun select(fromX: Float, fromY: Float, toX: Float, toY: Float) =
        PreviewCaptureMath.select(fromX, fromY, toX, toY, 1080, 2000, slop = 8 * density, minSize = PreviewCaptureMath.MIN_REGION_DP * density)

    @Test
    fun aDragSelectsTheSameRegionWhicheverWayItGoes() {
        val region = Region(Box(100, 200, 500, 800))
        assertEquals(region, select(100f, 200f, 500f, 800f)) // down and right
        assertEquals(region, select(500f, 800f, 100f, 200f)) // up and left
        assertEquals(region, select(500f, 200f, 100f, 800f)) // down and left
        assertEquals(region, select(100f, 800f, 500f, 200f)) // up and right
        // Touch points between pixels: every pixel the drag touched is in.
        assertEquals(region, select(100.4f, 200.7f, 499.2f, 799.5f))
    }

    @Test
    fun aDragLeavingTheViewStopsAtItsEdges() {
        assertEquals(Region(Box(900, 1800, 1080, 2000)), select(900f, 1800f, 1400f, 2600f))
        assertEquals(Region(Box(0, 0, 300, 400)), select(-60f, -35f, 300f, 400f))
        assertEquals(Region(Box(0, 0, 1080, 2000)), select(1200f, 2100f, -10f, -10f))
        // Entirely beside the view: nothing of the page in it, so it counts as a tap.
        assertEquals(Whole, select(1100f, 100f, 1500f, 900f))
    }

    @Test
    fun aTapTakesTheWholePage() {
        assertEquals(Whole, select(540f, 1000f, 540f, 1000f))
        // Moved less than the slop: a tap, even where a region that small would count.
        assertEquals(Whole, PreviewCaptureMath.select(540f, 1000f, 552f, 1009f, 1080, 2000, slop = 21f, minSize = 1f))
        assertEquals(Region(Box(540, 1000, 570, 1030)), PreviewCaptureMath.select(540f, 1000f, 570f, 1030f, 1080, 2000, slop = 21f, minSize = 1f))
    }

    @Test
    fun aSliverTakesTheWholePage() {
        // A long drag 40 px high, or 62 px wide, is under 24 dp on one side.
        assertEquals(Whole, select(100f, 500f, 900f, 540f))
        assertEquals(Whole, select(100f, 500f, 162f, 1500f))
        assertEquals(Region(Box(100, 500, 163, 563)), select(100f, 500f, 163f, 563f))
    }

    @Test
    fun viewPixelsAsCssPixelsAtOddDensities() {
        // Viewports: 1080 × 2154 px at 2.625 is 411 × 821 CSS px, 1440 × 3040 px at 3.5 is 411 × 869.
        assertEquals(411, PreviewCaptureMath.css(1080, 2.625f))
        assertEquals(821, PreviewCaptureMath.css(2154, 2.625f))
        assertEquals(411, PreviewCaptureMath.css(1440, 3.5f))
        assertEquals(869, PreviewCaptureMath.css(3040, 3.5f))
        // Scrolled 5250 px down: 2000 CSS px. Halves round up, as the page's Math.round does.
        assertEquals(2000, PreviewCaptureMath.css(5250, 2.625f))
        assertEquals(541, PreviewCaptureMath.css(1081, 2f))
        // A region: its edges are rounded, its size is what lies between them …
        assertEquals(Box(100, 200, 400, 500), PreviewCaptureMath.css(Box(263, 525, 1050, 1313), 2.625f))
        assertEquals(Box(29, 57, 343, 400), PreviewCaptureMath.css(Box(100, 200, 1200, 1400), 3.5f))
        // … so a region reaching the view's edge ends at the viewport's edge (411), not one past it.
        val edge = PreviewCaptureMath.css(Box(2, 0, 1080, 2154), 2.625f)
        assertEquals(Box(1, 0, 411, 821), edge)
        assertEquals(410, edge.width)
    }

    @Test
    fun aRegionInABitmapSmallerThanTheView() {
        // View-sized: the crop is the region.
        assertEquals(Box(100, 200, 500, 800), PreviewCaptureMath.crop(Box(100, 200, 500, 800), 1080, 2000, 1080, 2000))
        // Half the size: a bitmap pixel the region covers in part is kept.
        assertEquals(Box(50, 100, 251, 401), PreviewCaptureMath.crop(Box(101, 201, 501, 801), 1080, 2000, 540, 1000))
        // Two thirds wide: exact where the edges fall on whole pixels, outward where they don't.
        assertEquals(Box(200, 399, 600, 1000), PreviewCaptureMath.crop(Box(300, 600, 900, 1500), 1080, 2000, 720, 1333))
        assertEquals(Box(0, 0, 720, 1333), PreviewCaptureMath.crop(Box(0, 0, 1080, 2000), 1080, 2000, 720, 1333))
        // Never empty, also at the far corner of a tenth-size bitmap.
        assertEquals(Box(107, 199, 108, 200), PreviewCaptureMath.crop(Box(1075, 1995, 1080, 2000), 1080, 2000, 108, 200))
        assertEquals(Box(107, 199, 108, 200), PreviewCaptureMath.crop(Box(1080, 2000, 1080, 2000), 1080, 2000, 108, 200))
    }

    @Test
    fun theLongestEdgeFits2560() {
        assertEquals(1182 to 2560, PreviewCaptureMath.fit(1440, 3120)) // portrait QHD+
        assertEquals(2560 to 1182, PreviewCaptureMath.fit(3120, 1440)) // landscape
        assertEquals(1080 to 2400, PreviewCaptureMath.fit(1080, 2400)) // small enough already
        assertEquals(2560 to 1600, PreviewCaptureMath.fit(2560, 1600))
        assertEquals(1 to 2560, PreviewCaptureMath.fit(1, 5000)) // never 0 px
    }

    @Test
    fun aPngOver3MiBGoesAsJpeg() {
        assertEquals(Format.PNG, PreviewCaptureMath.format(3 * 1024 * 1024))
        assertEquals(Format.JPEG, PreviewCaptureMath.format(3 * 1024 * 1024 + 1))
        // MiB, not MB: 3.1 million bytes still go as PNG.
        assertEquals(Format.PNG, PreviewCaptureMath.format(3_100_000))
    }
}
