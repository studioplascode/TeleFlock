package dev.teleflock.android

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * The geometry and the encoding choice behind "Send what you see" ([SendWhatYouSee]): what a
 * capture gesture selects, where a selection lies in the captured bitmap, view pixels as the
 * page's CSS pixels, and how large and in which format the image goes to the app. No Android
 * types: the JVM unit tests cover it.
 */
internal object PreviewCaptureMath {
    /** Longest edge of a capture in image pixels (the composer scales attached images the same way). */
    const val MAX_EDGE = 2560

    /** A PNG larger than this (3 MiB, the composer's threshold) goes as JPEG ([JPEG_QUALITY]) instead. */
    const val MAX_PNG_BYTES = 3 * 1024 * 1024

    const val JPEG_QUALITY = 88

    /** A drag smaller than this (dp) on either side counts as a tap: no accidental slivers. */
    const val MIN_REGION_DP = 24f

    /** Whole pixels, `[left, right) × [top, bottom)`. */
    data class Box(val left: Int, val top: Int, val right: Int, val bottom: Int) {
        val width: Int get() = right - left
        val height: Int get() = bottom - top
    }

    /** What a capture gesture chose. */
    sealed interface Selection

    /** The whole visible page. */
    data object Whole : Selection

    /** A dragged rectangle of the view, in view px. */
    data class Region(val box: Box) : Selection

    enum class Format(val mime: String) {
        PNG("image/png"),
        JPEG("image/jpeg"),
    }

    /**
     * What a gesture from ([fromX], [fromY]) to ([toX], [toY]) selects in a [width] × [height] px
     * view (touch coordinates: either end may lie outside the view). Moved no further than [slop]
     * px, it is a tap: the whole page. Otherwise the rectangle between the two points, whichever
     * way the drag went, with every pixel it touches and no pixel outside the view; smaller than
     * [minSize] px on either side, it counts as a tap as well.
     */
    fun select(fromX: Float, fromY: Float, toX: Float, toY: Float, width: Int, height: Int, slop: Float, minSize: Float): Selection {
        if (hypot(toX - fromX, toY - fromY) <= slop) return Whole
        val box = Box(
            left = floor(minOf(fromX, toX)).toInt().coerceIn(0, width),
            top = floor(minOf(fromY, toY)).toInt().coerceIn(0, height),
            right = ceil(maxOf(fromX, toX)).toInt().coerceIn(0, width),
            bottom = ceil(maxOf(fromY, toY)).toInt().coerceIn(0, height),
        )
        return if (box.width < minSize || box.height < minSize) Whole else Region(box)
    }

    /**
     * [region] of a [viewWidth] × [viewHeight] px view in a [bitmapWidth] × [bitmapHeight] capture
     * of that view: scaled when the capture isn't view-sized, a bitmap pixel the region covers
     * only in part kept (rounded outward), clamped to the bitmap and never empty.
     */
    fun crop(region: Box, viewWidth: Int, viewHeight: Int, bitmapWidth: Int, bitmapHeight: Int): Box {
        val left = scaledDown(region.left, viewWidth, bitmapWidth).coerceIn(0, bitmapWidth - 1)
        val top = scaledDown(region.top, viewHeight, bitmapHeight).coerceIn(0, bitmapHeight - 1)
        return Box(
            left = left,
            top = top,
            right = scaledUp(region.right, viewWidth, bitmapWidth).coerceIn(left + 1, bitmapWidth),
            bottom = scaledUp(region.bottom, viewHeight, bitmapHeight).coerceIn(top + 1, bitmapHeight),
        )
    }

    /** [px] view pixels as the page's CSS pixels ([density] view px each), rounded (halves up). */
    fun css(px: Int, density: Float): Int = (px / density.toDouble()).roundToInt()

    /**
     * [box] (view px) in CSS pixels: its edges rounded, its size what lies between them, so a box
     * that reaches the view's edge ends exactly at the edge of the rounded viewport.
     */
    fun css(box: Box, density: Float): Box =
        Box(css(box.left, density), css(box.top, density), css(box.right, density), css(box.bottom, density))

    /** [width] × [height] scaled down proportionally until its longest edge is at most [MAX_EDGE]. */
    fun fit(width: Int, height: Int): Pair<Int, Int> {
        val longest = max(width, height)
        if (longest <= MAX_EDGE) return width to height
        // v × MAX_EDGE / longest, rounded (halves up) in whole numbers: the longest edge lands on MAX_EDGE exactly.
        fun scaled(v: Int) = ((2L * v * MAX_EDGE + longest) / (2L * longest)).toInt().coerceAtLeast(1)
        return scaled(width) to scaled(height)
    }

    /** The format of a capture whose PNG came out [pngBytes] long. */
    fun format(pngBytes: Int): Format = if (pngBytes > MAX_PNG_BYTES) Format.JPEG else Format.PNG

    /** `v × to / from`, rounded down. */
    private fun scaledDown(v: Int, from: Int, to: Int): Int = (v.toLong() * to / from).toInt()

    /** `v × to / from`, rounded up. */
    private fun scaledUp(v: Int, from: Int, to: Int): Int = ((v.toLong() * to + from - 1) / from).toInt()
}
