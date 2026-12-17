package dev.teleflock.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

/**
 * A preview tunnel's page (`open_preview`) in a window of its own, with Reload, Open in browser and
 * Close. Its WebView is a plain one: no JavaScript interface, no document-start scripts, no request
 * interception, so nothing it loads can reach the app's commands. A frame of the app's own WebView
 * could: on Android wry injects Tauri's IPC script (with the invoke key) and the `ipc` bridge object
 * into every frame, and Tauri takes the top page's URL as the caller's origin, so a page framed
 * there would act as the app (docs/architecture.md §8, "Framed content").
 *
 * Navigations follow [PreviewLinks]: pages of the tunnel the window opened stay, other web pages
 * (another port, `localhost` included) open in the browser when tapped, and a page sending itself to
 * another site stays where it is. A page of another site that comes in all the same (a form posted
 * there, which no navigation policy is asked about, or a redirect after one) is stopped and cleared
 * at once, and the window goes back to the tunnel's page it showed last; when one comes in again
 * within 3 s (a form that submits itself), the window stays blank. Either way it says where the page
 * tried to go (each site at most once per 3 s), and Back skips the pages it left. Downloads go to the
 * browser too. Permission requests (camera, microphone, location) are
 * denied, files can be picked for an upload field (any it accepts, several when it takes several:
 * [chooserIntent]).
 *
 * Opened for an agent (its name and the app's token), the window offers Send to agent: what the
 * page shows, or a region of it, goes to the app as a picture for that agent ([SendWhatYouSee]).
 */
class PreviewActivity : ComponentActivity() {
    private lateinit var web: WebView
    private lateinit var progress: ProgressBar
    /** The address the preview opened: whose tunnel the window keeps to. */
    private lateinit var start: String
    /**
     * The tunnel's page the window showed last ([start] at first): where it goes back to from another
     * site's page, and what Reload and Open in browser fall back to.
     */
    private lateinit var tunnelPage: String
    /** The document shown is one the window may not show ([PreviewLinks.leftTunnel]): another site's, being left. */
    private var offTunnel = false
    /** Another site's page was just cleared: the blank page coming in goes on to [tunnelPage]. */
    private var returning = false
    /** Whether another site's page came in within [LATELY_MS]: then one more leaves the window blank. */
    private val left = PreviewLinks.Lately<Unit>(LATELY_MS)
    /** The sites the window named within [LATELY_MS] ([tell]), and its notice. */
    private val named = PreviewLinks.Lately<String>(LATELY_MS)
    private var notice: Toast? = null
    /** Send to agent, when the window was opened for one. */
    private var send: SendWhatYouSee? = null

    /**
     * Back steps through the tunnel's pages in the window's history, past the pages it left (another
     * site's, the blank one after it); with none left, back closes the window.
     */
    private val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            val steps = stepsBack()
            if (steps < 0) web.goBackOrForward(steps) else finish()
        }
    }

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        fileCallback?.onReceiveValue(pickedFiles(r.resultCode, r.data))
        fileCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val url = intent.getStringExtra(EXTRA_URL)
        if (url == null || !PreviewLinks.isLoopbackPage(url)) {
            finish()
            return
        }
        start = url
        tunnelPage = url
        WindowCompat.setDecorFitsSystemWindows(window, false)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(BG)
        }
        root.addView(bar(intent.getStringExtra(EXTRA_TITLE) ?: "Preview", intent.getStringExtra(EXTRA_SUBTITLE)))
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progressTintList = ColorStateList.valueOf(ACCENT)
            progressBackgroundTintList = ColorStateList.valueOf(BG)
        }
        root.addView(progress, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(2)))
        web = WebView(this).also(::configure)
        // The page, and Send to agent's views over it.
        val stage = FrameLayout(this)
        stage.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(stage, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        val agent = intent.getStringExtra(EXTRA_AGENT)
        val token = intent.getStringExtra(EXTRA_TOKEN)
        if (!agent.isNullOrBlank() && !token.isNullOrEmpty()) send = SendWhatYouSee(this, web, stage, agent, token, url)

        // Edge to edge (enforced from Android 15): the bars and the keyboard pad the window.
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val i = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
        onBackPressedDispatcher.addCallback(this, back)
        // Added last, so it comes first: back leaves capture mode before it goes through the page's history.
        send?.let { onBackPressedDispatcher.addCallback(this, it.back) }
        web.loadUrl(url)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(w: WebView) {
        w.settings.apply {
            javaScriptEnabled = true // a dev server's page is an app
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false) // window.open and target=_blank navigate this window, through the policy below
            setGeolocationEnabled(false)
        }
        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url.toString()
                val route = PreviewLinks.route(url, start)
                if (route == PreviewLinks.Route.STAY) return false
                if (request.isForMainFrame) {
                    // Only a tap leaves the app: a page sending itself to another site (a redirect) stays put, and is named.
                    if (route == PreviewLinks.Route.BROWSER) {
                        if (request.hasGesture()) openInBrowser(url) else PreviewLinks.leftTunnel(url, start)?.let { tell(it) }
                    }
                    // Refused, a navigation leaves the document shown: not another site's under the agent's name.
                    if (offTunnel) view.loadUrl(BLANK)
                }
                return true
            }

            /**
             * A page came in: a main-frame navigation committed, POSTs included, which
             * [shouldOverrideUrlLoading] never sees. Another site's is stopped and cleared at once: the
             * blank page needs no network, so that site's server can't keep its page up, and while it
             * loads the window's address is the blank page's, which Send to agent refuses. The window then
             * goes back to [tunnelPage]; when another site's page came in within [LATELY_MS] already, it
             * stays blank.
             */
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                val resume = returning
                returning = false
                val site = PreviewLinks.leftTunnel(url, start)
                offTunnel = site != null
                if (site == null) {
                    if (resume && url == BLANK) view.loadUrl(tunnelPage)
                    return
                }
                view.stopLoading()
                tell(site)
                returning = !left.seen(Unit, SystemClock.uptimeMillis())
                view.loadUrl(BLANK)
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (url != null && PreviewLinks.sameTunnel(url, start)) tunnelPage = url
                back.isEnabled = view.canGoBack()
            }

            /** The renderer died: close the preview instead of letting the app go down with it. */
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                finish()
                return true
            }
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress < 100) View.VISIBLE else View.INVISIBLE
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    pickFiles.launch(chooserIntent(params))
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback = null
                    false
                }
            }
        }
        w.setDownloadListener { url, _, _, _, _ -> if (PreviewLinks.isWebUrl(url)) openInBrowser(url) }
    }

    /** How far back (a negative step) the nearest earlier page of the tunnel is in the window's history; 0 for none. */
    private fun stepsBack(): Int {
        val history = web.copyBackForwardList()
        for (i in history.currentIndex - 1 downTo 0) {
            val url = history.getItemAtIndex(i)?.url ?: continue
            if (PreviewLinks.sameTunnel(url, start)) return i - history.currentIndex
        }
        return 0
    }

    /** The page shown, when the window may show it and it isn't blank: a page of the tunnel, or a document one made. */
    private fun shownPage(): String? = web.url?.takeIf { !offTunnel && it != BLANK && PreviewLinks.leftTunnel(it, start) == null }

    /** Reloads the page shown; a blank one (the window left another site's page) gives way to the tunnel's last page. */
    private fun reloadPage() {
        if (shownPage() != null) web.reload() else web.loadUrl(tunnelPage)
    }

    /**
     * Says that the page tried to open [site]: each site at most once per [LATELY_MS], a newer notice
     * replacing the one shown, so a page can't queue them up.
     */
    private fun tell(site: String) {
        if (named.seen(site, SystemClock.uptimeMillis())) return
        notice?.cancel()
        notice = Toast.makeText(this, "The preview tried to open $site", Toast.LENGTH_LONG).apply { show() }
    }

    /**
     * The system picker for an upload field: the WebView's own request (GET_CONTENT for openable
     * files, several when the field takes several), asking for the field's whole accept list
     * ([FileChooser.mimeTypes]) under the any-file type, so a list that names a document opens the
     * document picker rather than the photo picker. WebViews before 101 typed the request with the
     * list's first entry as it stood (`image/png`, or `.pdf`, which nothing opens) and set no list
     * and no multiple pick. A folder or save request goes as the WebView made it.
     */
    private fun chooserIntent(params: WebChromeClient.FileChooserParams): Intent {
        val intent = params.createIntent()
        if (intent.action != Intent.ACTION_GET_CONTENT && intent.action != Intent.ACTION_OPEN_DOCUMENT) return intent
        val types = FileChooser.mimeTypes(params.acceptTypes) { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }
        intent.removeExtra(Intent.EXTRA_MIME_TYPES)
        if (types.size == 1) {
            intent.type = types[0]
        } else {
            intent.type = "*/*"
            if (types.isNotEmpty()) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        }
        if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        return intent
    }

    /**
     * The files picked: all of a multiple pick (the picker lists them in `clipData`, which
     * `FileChooserParams.parseResult` never reads), and only another app's content. The picker is a
     * third-party app: a `file://` URI or one of this app's own providers would hand the previewed
     * page a file this app can read but the user never picked ([Share.isForeignContentUri]). None
     * left: nothing is picked.
     */
    private fun pickedFiles(resultCode: Int, data: Intent?): Array<Uri>? {
        if (resultCode != Activity.RESULT_OK) return null
        val picked = data?.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } }.orEmpty()
        val all = picked.ifEmpty { WebChromeClient.FileChooserParams.parseResult(resultCode, data)?.toList().orEmpty() }
        val safe = all.filter { Share.isForeignContentUri(it, packageName) }
        return if (safe.isNotEmpty()) safe.toTypedArray() else null
    }

    /** Title, subtitle and the window's buttons. */
    private fun bar(title: String, subtitle: String?): View {
        val texts = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(4), 0, dp(4), 0)
            addView(TextView(this@PreviewActivity).apply {
                text = title
                setTextColor(FG)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                typeface = Typeface.DEFAULT_BOLD
                setSingleLine(true)
                ellipsize = TextUtils.TruncateAt.END
            })
            if (!subtitle.isNullOrBlank()) addView(TextView(this@PreviewActivity).apply {
                text = subtitle
                setTextColor(MUTE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                typeface = Typeface.MONOSPACE
                setSingleLine(true)
                ellipsize = TextUtils.TruncateAt.MIDDLE
            })
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(56)
            setPadding(dp(4), 0, dp(4), 0)
            addView(button(R.drawable.tf_preview_close, "Close preview") { finish() })
            addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(button(R.drawable.tf_preview_reload, "Reload") { reloadPage() })
            addView(button(R.drawable.tf_preview_open, "Open in browser") { openInBrowser(shownPage()?.takeIf(PreviewLinks::isWebUrl) ?: tunnelPage) })
        }
    }

    private fun button(icon: Int, label: String, onClick: () -> Unit) = ImageButton(this).apply {
        setImageResource(icon)
        contentDescription = label
        ViewCompat.setTooltipText(this, label)
        val ripple = TypedValue()
        theme.resolveAttribute(android.R.attr.selectableItemBackgroundBorderless, ripple, true)
        setBackgroundResource(ripple.resourceId)
        layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
        setOnClickListener { onClick() }
    }

    private fun openInBrowser(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "No app can open $url", Toast.LENGTH_SHORT).show()
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    override fun onPause() {
        super.onPause()
        if (::web.isInitialized) web.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) web.onResume()
    }

    override fun onDestroy() {
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        send?.close()
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_URL = "dev.teleflock.android.preview.URL"
        private const val EXTRA_TITLE = "dev.teleflock.android.preview.TITLE"
        private const val EXTRA_SUBTITLE = "dev.teleflock.android.preview.SUBTITLE"
        private const val EXTRA_AGENT = "dev.teleflock.android.preview.AGENT"
        private const val EXTRA_TOKEN = "dev.teleflock.android.preview.TOKEN"

        private const val BLANK = "about:blank"

        /** How long another site's page coming in, or a site the window named, counts as lately. */
        private const val LATELY_MS = 3_000L

        // TeleFlock's dark surface (src/design/styles/tokens.css): bg, ink, mute, accent.
        internal const val BG = 0xFF0B0B10.toInt()
        internal const val FG = 0xFFF5F5F7.toInt()
        internal const val MUTE = 0xFF9A9AAD.toInt()
        internal const val ACCENT = 0xFFA35CF0.toInt()

        /**
         * Opens `url` (a loopback page, [PreviewLinks.isLoopbackPage]) under `title` and `subtitle`.
         * With `agent` (its name) and `token`, the window offers Send to agent; its captures carry
         * `token` ([PreviewCaptures]).
         */
        fun intent(context: Context, url: String, title: String, subtitle: String?, agent: String?, token: String?): Intent =
            Intent(context, PreviewActivity::class.java)
                .putExtra(EXTRA_URL, url)
                .putExtra(EXTRA_TITLE, title)
                .putExtra(EXTRA_SUBTITLE, subtitle)
                .putExtra(EXTRA_AGENT, agent)
                .putExtra(EXTRA_TOKEN, token)
    }
}
