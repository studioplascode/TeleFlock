package dev.teleflock.android

import java.net.URI

/**
 * Which addresses a preview window ([PreviewActivity]) shows and where its navigations go. A
 * preview is a dev server on an agent host, reached through a tunnel that listens on this device's
 * IPv4 loopback only (`http://127.0.0.1:<port>/`): the window opens only such a page and keeps to
 * that tunnel (its scheme and port). `localhost` is another site: it may be `::1`, where no tunnel
 * listens and another program may answer. Other web pages, another tunnel's or local service's port
 * included, open in the browser when tapped, and anything else (`intent:`, `file:`, `content:`,
 * `javascript:` …) goes nowhere. A page of another site that comes in all the same (a form posted
 * there, which no navigation policy is asked about) is named ([leftTunnel]) and left at once. So what
 * the window shows, and a capture of it is labelled with, is always the page of the tunnel it was
 * opened for. The app's network security config lets `127.0.0.1` through in clear text.
 */
internal object PreviewLinks {
    enum class Route {
        /** Load in the preview window. */
        STAY,
        /** Hand to the browser (on a tap; refused otherwise). */
        BROWSER,
        /** Go nowhere. */
        REFUSE,
    }

    /** Where the tunnels listen: never `localhost`, which may be `::1`. */
    private const val LOOPBACK = "127.0.0.1"

    /** Longest page address a capture reports ([reportedUrl]). */
    const val MAX_REPORTED_URL = 2048

    /** Longest host (with its port) [leftTunnel] names: a longer one keeps its end, the part that says whose site it is. */
    const val MAX_SITE_HOST = 64

    /** Longest scheme [leftTunnel] names. */
    private const val MAX_SCHEME = 16

    /** The scheme of an address java.net.URI won't parse. */
    private val SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*):")

    /** An http(s) page on this device's loopback: what `open_preview` shows. */
    fun isLoopbackPage(url: String): Boolean = tunnelOf(url) != null

    /** [url] is a page of the same tunnel as [opened]: a loopback page of its scheme and port. */
    fun sameTunnel(url: String, opened: String): Boolean = tunnelOf(url)?.let { it == tunnelOf(opened) } ?: false

    /**
     * The address a capture of the window reports ("Send what you see"): the page's own, which the
     * page controls, while it is a page of the window's tunnel ([opened], the address the window
     * opened) of at most [MAX_REPORTED_URL] characters, else [opened].
     */
    fun reportedUrl(current: String?, opened: String): String =
        current?.takeIf { it.length <= MAX_REPORTED_URL && sameTunnel(it, opened) } ?: opened

    /** An http(s) address the browser can open. */
    fun isWebUrl(url: String): Boolean = parse(url)?.let(::isWeb) ?: false

    /** Where a navigation to [url] goes in a window opened at [opened]. */
    fun route(url: String, opened: String): Route = when {
        sameTunnel(url, opened) || url == "about:blank" -> Route.STAY
        // A document the page made itself (`URL.createObjectURL`), from its own origin.
        url.startsWith("blob:") && sameTunnel(url.removePrefix("blob:"), opened) -> Route.STAY
        isWebUrl(url) -> Route.BROWSER
        else -> Route.REFUSE
    }

    /**
     * Whether a window opened at [opened] may show [url], a page that came in: null when it may (a
     * page of its tunnel, `about:blank`, a document the page made itself; no address at all), else the
     * site the page went to, as the window names it: `scheme://host[:port]`, without the user info,
     * path, query and fragment the page chose; an address without a host by its scheme (`data:`).
     */
    fun leftTunnel(url: String?, opened: String): String? =
        if (url == null || route(url, opened) == Route.STAY) null else siteOf(url)

    /**
     * To do something at most once per [ms] for the same key: [seen] tells whether [key] was noted
     * less than [ms] before [now], and notes it at [now] either way, so what keeps happening stays
     * seen. Keys quiet for [ms] are forgotten.
     */
    class Lately<K>(private val ms: Long) {
        private val at = HashMap<K, Long>()

        fun seen(key: K, now: Long): Boolean {
            at.values.removeAll { now - it >= ms }
            return at.put(key, now) != null
        }
    }

    /** [url]'s site ([leftTunnel]). An address java.net.URI won't parse (`|`, `{` …) is cut at its path, query or fragment. */
    private fun siteOf(url: String): String {
        val u = parse(url)
        val scheme = u?.scheme ?: SCHEME.find(url)?.groupValues?.get(1) ?: return "another page"
        val authority = if (u != null) {
            u.rawAuthority
        } else {
            url.substring(scheme.length + 1).takeIf { it.startsWith("//") }?.drop(2)?.takeWhile { it !in "/\\?#" }
        }
        val host = authority?.substringAfterLast('@')?.lowercase().orEmpty()
        val name = scheme.lowercase().let { if (it.length <= MAX_SCHEME) it else it.take(MAX_SCHEME - 1) + "…" }
        return when {
            host.isEmpty() -> "$name:"
            host.length > MAX_SITE_HOST -> "$name://…" + host.takeLast(MAX_SITE_HOST - 1)
            else -> "$name://$host"
        }
    }

    /** The scheme and port of a loopback page (without user info), or null for any other address. */
    private fun tunnelOf(url: String): Pair<String, Int>? {
        val u = parse(url)?.takeIf { isWeb(it) && it.rawUserInfo == null && it.host == LOOPBACK } ?: return null
        val scheme = u.scheme.lowercase()
        return scheme to if (u.port != -1) u.port else if (scheme == "https") 443 else 80
    }

    private fun isWeb(u: URI): Boolean = u.scheme?.lowercase().let { it == "http" || it == "https" } && !u.host.isNullOrEmpty()

    /** Strict RFC 3986 parsing: an address Chromium would read differently (`\`, spaces) is refused. */
    private fun parse(url: String): URI? = try {
        URI(url)
    } catch (_: Exception) {
        null
    }
}
