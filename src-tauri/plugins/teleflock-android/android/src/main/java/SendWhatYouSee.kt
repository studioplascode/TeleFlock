package dev.teleflock.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.TextUtils
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import app.tauri.plugin.JSObject
import dev.teleflock.android.PreviewCaptureMath.Box
import dev.teleflock.android.PreviewCaptureMath.Region
import dev.teleflock.android.PreviewCaptureMath.Selection
import dev.teleflock.android.PreviewCaptureMath.Whole
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.math.hypot
import kotlin.math.max

/**
 * "Send what you see" in a preview window ([PreviewActivity]): the Send to agent button over the
 * page and the capture mode it opens, where a drag marks a region and a tap takes the whole
 * visible page. The capture goes to the app through [PreviewCaptures] and the window closes: the
 * app, below it, opens its send sheet with it. Only the page's pixels and what the window measures
 * itself cross over; the one thing the page sets, its address, passes [PreviewLinks.reportedUrl].
 *
 * The capture is the WebView's visible area as the screen shows it: a [PixelCopy] of the window
 * (exact for the GPU-drawn page) from Android 8, the WebView drawn into a bitmap before. Capture
 * mode's own views are hidden first, and the copy waits for a frame drawn without them.
 */
internal class SendWhatYouSee(
    private val activity: ComponentActivity,
    private val web: WebView,
    stage: FrameLayout,
    agent: String,
    /** The app's token, returned verbatim with the capture. */
    private val token: String,
    /** The address the window opened: what a capture reports when the page's own won't do. */
    private val opened: String,
) {
    private enum class Mode { BROWSE, SELECT, CAPTURE }

    private val density = activity.resources.displayMetrics.density
    private var mode = Mode.BROWSE

    /** Bumped whenever capture mode ends: a capture still under way for an earlier attempt is dropped. */
    private var attempt = 0

    /** When the shutter's flash is over (uptime ms): the window stays until then. */
    private var flashEnds = 0L

    /** Back leaves capture mode, ahead of the page's history. */
    val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = browse()
    }

    private val overlay = SelectionOverlay(
        activity,
        density,
        slop = ViewConfiguration.get(activity).scaledTouchSlop.toFloat(),
        minSize = PreviewCaptureMath.MIN_REGION_DP * density,
    )
    private val flash = View(activity)
    private val hint = hint()
    private val button = button(clip(agent.trim()))

    init {
        overlay.visibility = View.GONE
        overlay.onSelected = ::capture
        overlay.onDragging = { dragging -> hint.animate().alpha(if (dragging) 0f else 1f).setDuration(FADE_MS) }
        flash.setBackgroundColor(Color.WHITE)
        flash.visibility = View.GONE
        hint.visibility = View.GONE
        for (v in listOf(overlay, flash)) {
            stage.addView(v, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        stage.addView(
            hint,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL)
                .apply { setMargins(dp(16), dp(12), dp(16), 0) },
        )
        stage.addView(
            button,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(48), Gravity.BOTTOM or Gravity.END)
                .apply { setMargins(dp(16), dp(16), dp(16), dp(16)) },
        )
    }

    /** The window is going: nothing under way reaches the app any more. */
    fun close() {
        attempt++
    }

    /**
     * The window shows a page of the tunnel it was opened for. Navigations keep to it
     * ([PreviewLinks.route]), but a form posted elsewhere is never asked about: such a page is not
     * the agent's, and is not captured under its name.
     */
    private fun onItsTunnel(): Boolean = PreviewLinks.sameTunnel((web.url ?: "").removePrefix("blob:"), opened)

    /** Capture mode: the page takes no touches; a drag marks a region, a tap takes the whole page. */
    private fun select() {
        if (!onItsTunnel()) {
            Toast.makeText(activity, OTHER_PAGE, Toast.LENGTH_LONG).show()
            return
        }
        mode = Mode.SELECT
        back.isEnabled = true
        button.animate().cancel()
        button.visibility = View.GONE
        overlay.reset()
        fadeIn(overlay)
        fadeIn(hint)
    }

    /** Back to the page as it was: capture mode off, the button back. */
    private fun browse() {
        attempt++
        mode = Mode.BROWSE
        back.isEnabled = false
        overlay.active = false
        fadeOut(overlay)
        fadeOut(hint)
        fadeIn(button)
    }

    /** Hides capture mode's views, then takes the page once a frame without them is drawn. */
    private fun capture(selection: Selection) {
        if (mode != Mode.SELECT) return
        mode = Mode.CAPTURE
        overlay.blank = true
        hint.animate().cancel()
        hint.visibility = View.INVISIBLE
        val current = attempt
        val viewWidth = overlay.width
        val viewHeight = overlay.height
        val grab = Runnable { grab(current, selection, viewWidth, viewHeight) }
        if (Build.VERSION.SDK_INT >= 29) {
            // Runs once the frame drawn next (the one without them) went to the screen's buffer: what PixelCopy reads.
            web.viewTreeObserver.registerFrameCommitCallback(grab)
        } else {
            // The first callback runs before the next frame is drawn, the second one after it.
            web.postOnAnimation { web.postOnAnimation(grab) }
        }
    }

    /** Copies the WebView's visible area; [selection] was made on a [viewWidth] × [viewHeight] px view. */
    private fun grab(attempt: Int, selection: Selection, viewWidth: Int, viewHeight: Int) {
        if (attempt != this.attempt) return
        if (!onItsTunnel()) return failed(attempt, OTHER_PAGE)
        val width = web.width
        val height = web.height
        val bitmap = if (width > 0 && height > 0) bitmap(width, height) else null
        if (bitmap == null) return failed(attempt)
        val capture = describe(width, height, selection)
        val crop = (selection as? Region)?.let { PreviewCaptureMath.crop(it.box, viewWidth, viewHeight, width, height) }
        if (Build.VERSION.SDK_INT >= 26) {
            val at = IntArray(2)
            web.getLocationInWindow(at)
            val area = Rect(at[0], at[1], at[0] + width, at[1] + height)
            try {
                PixelCopy.request(activity.window, area, bitmap, { result ->
                    if (result == PixelCopy.SUCCESS) {
                        keep(attempt, bitmap, crop, capture)
                    } else {
                        bitmap.recycle()
                        failed(attempt)
                    }
                }, main)
            } catch (_: IllegalArgumentException) { // the window has no surface (any more)
                bitmap.recycle()
                failed(attempt)
            }
        } else {
            // The visible area lies at the WebView's scroll offset in its own drawing.
            val canvas = Canvas(bitmap)
            canvas.translate(-web.scrollX.toFloat(), -web.scrollY.toFloat())
            web.draw(canvas)
            keep(attempt, bitmap, crop, capture)
        }
    }

    /** The capture's description, all measured by the window ([PreviewCaptures]); [encode] adds the image. */
    private fun describe(width: Int, height: Int, selection: Selection): JSObject {
        val capture = JSObject()
        capture.put("id", UUID.randomUUID().toString())
        capture.put("token", token)
        capture.put("url", PreviewLinks.reportedUrl(web.url, opened))
        capture.put("viewport", JSObject().apply {
            put("width", PreviewCaptureMath.css(width, density))
            put("height", PreviewCaptureMath.css(height, density))
        })
        // As written (2.625, not 2.625000047…): densities are decimal by nature.
        capture.put("density", density.toString().toDouble())
        capture.put("scroll", JSObject().apply {
            put("x", PreviewCaptureMath.css(web.scrollX, density))
            put("y", PreviewCaptureMath.css(web.scrollY, density))
        })
        if (selection is Region) {
            val css = PreviewCaptureMath.css(selection.box, density)
            capture.put("region", JSObject().apply {
                put("x", css.left)
                put("y", css.top)
                put("width", css.width)
                put("height", css.height)
            })
        }
        capture.put("at", System.currentTimeMillis())
        return capture
    }

    /** The pixels are in: the shutter, while the image is cropped and encoded off the main thread. */
    private fun keep(attempt: Int, bitmap: Bitmap, crop: Box?, capture: JSObject) {
        if (attempt != this.attempt) {
            bitmap.recycle()
            return
        }
        shutter()
        encoder.execute {
            val encoded = try {
                encode(bitmap, crop, capture)
            } catch (_: Exception) {
                null
            } catch (_: OutOfMemoryError) {
                null
            } finally {
                bitmap.recycle()
            }
            main.post { deliver(attempt, encoded) }
        }
    }

    /** Queues the capture once the flash is over; the window closes and the app takes it from there. */
    private fun deliver(attempt: Int, capture: JSObject?) {
        if (attempt != this.attempt || activity.isFinishing) return
        if (capture == null) return failed(attempt)
        val wait = flashEnds - SystemClock.uptimeMillis()
        if (wait > 0) {
            main.postDelayed({ deliver(attempt, capture) }, wait)
            return
        }
        PreviewCaptures.put(capture)
        activity.finish()
    }

    private fun failed(attempt: Int, why: String = "Couldn't capture the page") {
        if (attempt != this.attempt || activity.isFinishing) return
        Toast.makeText(activity, why, Toast.LENGTH_SHORT).show()
        browse()
    }

    /** A short white flash over the page and a haptic tick: it is taken. */
    private fun shutter() {
        flash.animate().cancel()
        flash.alpha = 0.85f
        flash.visibility = View.VISIBLE
        flash.animate().alpha(0f).setDuration(FLASH_MS).withEndAction { flash.visibility = View.GONE }
        flashEnds = SystemClock.uptimeMillis() + FLASH_MS
        web.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }

    private fun fadeOut(v: View) {
        v.animate().cancel()
        if (v.visibility == View.VISIBLE) v.animate().alpha(0f).setDuration(FADE_MS).withEndAction { v.visibility = View.GONE }
        else v.visibility = View.GONE
    }

    private fun fadeIn(v: View) {
        v.animate().cancel()
        v.alpha = 0f
        v.visibility = View.VISIBLE
        v.animate().alpha(1f).setDuration(FADE_MS)
    }

    /** "Send to agent": white on the accent, the camera before the words. */
    private fun button(agent: String) = TextButton(activity).apply {
        text = "Send to agent"
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER_VERTICAL
        setSingleLine(true)
        setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.tf_preview_capture, 0, 0, 0)
        compoundDrawablePadding = dp(8)
        setPaddingRelative(dp(16), 0, dp(20), 0)
        background = RippleDrawable(ColorStateList.valueOf(RIPPLE), pill(PreviewActivity.ACCENT, dp(24)), null)
        elevation = dp(6).toFloat()
        contentDescription = "Send what you see to $agent"
        ViewCompat.setTooltipText(this, contentDescription)
        isFocusable = true
        setOnClickListener { select() }
    }

    /** Capture mode's hint and its Cancel, a dark glass pill at the top of the page. */
    private fun hint() = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = dp(40)
        setPaddingRelative(dp(16), dp(2), dp(2), dp(2))
        background = pill(GLASS, dp(20)).apply { setStroke(dp(1), HAIRLINE) }
        // Touches on the words go on to the layer below: a drag may start under them, a tap takes the page.
        addView(TextView(activity).apply {
            text = "Drag to mark a region · tap for the whole page"
            setTextColor(PreviewActivity.MUTE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        addView(TextButton(activity).apply {
            text = "Cancel"
            setTextColor(PreviewActivity.FG)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(12), 0, dp(12), 0)
            background = RippleDrawable(ColorStateList.valueOf(RIPPLE), null, pill(Color.WHITE, dp(18)))
            isFocusable = true
            setOnClickListener { browse() }
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36)).apply { marginStart = dp(4) })
    }

    private fun pill(color: Int, radius: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = radius.toFloat()
    }

    private fun dp(v: Int): Int = (v * density).toInt()

    companion object {
        private const val FADE_MS = 150L
        private const val FLASH_MS = 120L
        /** Longest agent name in the button's description. */
        private const val MAX_NAME = 40
        private const val OTHER_PAGE = "Only the agent's preview can be sent: this window shows another page now"

        // On PreviewActivity's dark surface: its bg at 92 %, a hairline of its ink at 12 %, a white ripple.
        private const val GLASS = (PreviewActivity.BG and 0xFFFFFF) or (0xEB shl 24)
        private const val HAIRLINE = (PreviewActivity.FG and 0xFFFFFF) or (0x1F shl 24)
        private const val RIPPLE = 0x3DFFFFFF

        private val main = Handler(Looper.getMainLooper())

        /** Crops and encodes captures, one at a time. */
        private val encoder = Executors.newSingleThreadExecutor()

        /** A view-sized bitmap for the copy, or null when there is no memory for one. */
        private fun bitmap(width: Int, height: Int): Bitmap? = try {
            Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        } catch (_: OutOfMemoryError) {
            null
        }

        /**
         * [crop] of [bitmap] (all of it without one), scaled to fit [PreviewCaptureMath.MAX_EDGE]
         * and encoded into [capture]: PNG, JPEG when the PNG is too large. Off the main thread.
         */
        private fun encode(bitmap: Bitmap, crop: Box?, capture: JSObject): JSObject {
            // The window's pixels are opaque: an RGB PNG is a quarter smaller than an RGBA one.
            bitmap.setHasAlpha(false)
            val part = if (crop == null || crop == Box(0, 0, bitmap.width, bitmap.height)) bitmap
            else Bitmap.createBitmap(bitmap, crop.left, crop.top, crop.width, crop.height)
            try {
                val (width, height) = PreviewCaptureMath.fit(part.width, part.height)
                val image = if (width == part.width && height == part.height) part else Bitmap.createScaledBitmap(part, width, height, true)
                try {
                    val png = compress(image, Bitmap.CompressFormat.PNG, 100)
                    val format = PreviewCaptureMath.format(png.size)
                    val bytes = if (format == PreviewCaptureMath.Format.PNG) png
                    else compress(image, Bitmap.CompressFormat.JPEG, PreviewCaptureMath.JPEG_QUALITY)
                    capture.put("mime", format.mime)
                    capture.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    capture.put("width", width)
                    capture.put("height", height)
                    return capture
                } finally {
                    if (image !== part) image.recycle()
                }
            } finally {
                if (part !== bitmap) part.recycle()
            }
        }

        private fun compress(image: Bitmap, format: Bitmap.CompressFormat, quality: Int): ByteArray {
            val out = ByteArrayOutputStream()
            check(image.compress(format, quality, out)) { "couldn't encode the capture as $format" }
            return out.toByteArray()
        }

        /** [name] cut to [MAX_NAME] characters, an ellipsis marking the cut (never inside a surrogate pair). */
        private fun clip(name: String): String {
            if (name.length <= MAX_NAME) return name
            var end = MAX_NAME - 1
            if (Character.isHighSurrogate(name[end - 1])) end--
            return name.substring(0, end).trimEnd() + "…"
        }
    }

    /** A TextView that accessibility services announce as a button. */
    @SuppressLint("AppCompatCustomView")
    private class TextButton(context: Context) : TextView(context) {
        override fun getAccessibilityClassName(): CharSequence = Button::class.java.name
    }

    /**
     * Capture mode's layer over the page. While [active] it takes every touch (the page gets none),
     * dims the page, and shows the region being dragged with its size in CSS px; a finished gesture
     * goes to [onSelected] ([PreviewCaptureMath.select]: a tap, or a drag too small, is the whole page).
     */
    @SuppressLint("ViewConstructor")
    private class SelectionOverlay(context: Context, private val density: Float, private val slop: Float, private val minSize: Float) : View(context) {
        var onSelected: ((Selection) -> Unit)? = null

        /** A drag began (true), or ended without a selection (false). */
        var onDragging: ((Boolean) -> Unit)? = null

        /** Takes the touches; once capture mode ends they go through to the page while the layer fades away. */
        var active = false

        /** Draws nothing (the page alone is captured); touches still end here. */
        var blank = false
            set(value) {
                field = value
                invalidate()
            }

        /** The pointer drawing the region, [NONE] between gestures. */
        private var pointer = NONE
        /** It moved further than the slop: a drag, not a tap. */
        private var dragging = false
        private var fromX = 0f
        private var fromY = 0f
        private var toX = 0f
        private var toY = 0f

        private val dim = Paint().apply { color = DIM }
        private val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 2 * density
            color = PreviewActivity.ACCENT
        }
        private val badge = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = PreviewActivity.ACCENT }
        private val label = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 12f, resources.displayMetrics)
            typeface = Typeface.DEFAULT_BOLD
        }
        private val ascent = label.fontMetrics.ascent
        private val labelHeight = label.fontMetrics.let { it.descent - it.ascent }
        private val badgeArea = RectF()

        init {
            isClickable = true
            contentDescription = "Capture the whole page"
        }

        /** Ready for a gesture, drawn. */
        fun reset() {
            active = true
            pointer = NONE
            dragging = false
            blank = false
        }

        @SuppressLint("ClickableViewAccessibility") // a tap is performClick
        override fun onTouchEvent(e: MotionEvent): Boolean {
            if (!active) return false
            if (blank) return true
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    pointer = e.getPointerId(0)
                    fromX = e.x
                    fromY = e.y
                    toX = fromX
                    toY = fromY
                    dragging = false
                }
                MotionEvent.ACTION_MOVE -> {
                    val i = e.findPointerIndex(pointer)
                    if (i >= 0) {
                        toX = e.getX(i)
                        toY = e.getY(i)
                        if (!dragging && hypot(toX - fromX, toY - fromY) > slop) {
                            dragging = true
                            onDragging?.invoke(true)
                        }
                        invalidate()
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> if (e.getPointerId(e.actionIndex) == pointer) {
                    toX = e.getX(e.actionIndex)
                    toY = e.getY(e.actionIndex)
                    pointer = NONE
                    dragging = false
                    val selection = PreviewCaptureMath.select(fromX, fromY, toX, toY, width, height, slop, minSize)
                    if (selection is Region) onSelected?.invoke(selection) else performClick()
                }
                MotionEvent.ACTION_CANCEL -> stop()
            }
            return true
        }

        /** A tap, or an accessibility service's click: the whole page. */
        override fun performClick(): Boolean {
            super.performClick()
            onSelected?.invoke(Whole)
            return true
        }

        override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
            // Turned or resized mid-drag: what was marked no longer matches the page.
            if (pointer != NONE) stop()
        }

        /** The gesture ends without a selection. */
        private fun stop() {
            pointer = NONE
            if (dragging) {
                dragging = false
                onDragging?.invoke(false)
            }
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            if (blank) return
            val selection = if (dragging) PreviewCaptureMath.select(fromX, fromY, toX, toY, width, height, slop, minSize) else Whole
            if (selection !is Region) {
                // Nothing marked yet (or too small to count): all of the page goes.
                canvas.drawColor(IDLE)
                return
            }
            val box = selection.box
            val w = width.toFloat()
            val h = height.toFloat()
            val l = box.left.toFloat()
            val t = box.top.toFloat()
            val r = box.right.toFloat()
            val b = box.bottom.toFloat()
            canvas.drawRect(0f, 0f, w, t, dim)
            canvas.drawRect(0f, t, l, b, dim)
            canvas.drawRect(r, t, w, b, dim)
            canvas.drawRect(0f, b, w, h, dim)
            val inset = edge.strokeWidth / 2
            canvas.drawRect(l + inset, t + inset, r - inset, b - inset, edge)
            drawSize(canvas, box)
        }

        /** The region's size in CSS px on a badge below it (above it near the page's bottom, else inside). */
        private fun drawSize(canvas: Canvas, box: Box) {
            val css = PreviewCaptureMath.css(box, density)
            val text = "${css.width} × ${css.height}"
            val padX = 8 * density
            val padY = 3 * density
            val gap = 8 * density
            val margin = 4 * density
            val bw = label.measureText(text) + 2 * padX
            val bh = labelHeight + 2 * padY
            val x = ((box.left + box.right - bw) / 2).coerceIn(margin, max(margin, width - margin - bw))
            var y = box.bottom + gap
            if (y + bh > height - margin) y = box.top - gap - bh
            if (y < margin) y = box.bottom - gap - bh
            y = y.coerceIn(margin, max(margin, height - margin - bh))
            badgeArea.set(x, y, x + bw, y + bh)
            canvas.drawRoundRect(badgeArea, bh / 2, bh / 2, badge)
            canvas.drawText(text, x + padX, y + padY - ascent, label)
        }

        companion object {
            private const val NONE = -1
            /** Over the page while nothing is marked. */
            private const val IDLE = 0x4D000000
            /** Over the page outside a marked region. */
            private const val DIM = 0x73000000
        }
    }
}
