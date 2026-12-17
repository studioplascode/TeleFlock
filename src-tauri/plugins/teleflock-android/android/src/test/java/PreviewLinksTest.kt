package dev.teleflock.android

import dev.teleflock.android.PreviewLinks.Route
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PreviewLinksTest {
    @Test
    fun opensOnlyLoopbackPages() {
        for (url in listOf(
            "http://127.0.0.1:5173/",
            "http://127.0.0.1:49152/app?x=1#top",
            "HTTP://127.0.0.1:3000/",
            "https://127.0.0.1:8443/",
        )) assertTrue(url, PreviewLinks.isLoopbackPage(url))

        for (url in listOf(
            "http://example.com/",
            // The tunnels listen on 127.0.0.1 only: `localhost` may be ::1, where another program may answer.
            "http://localhost:3000/",
            "HTTP://LOCALHOST:3000/",
            "http://[::1]:3000/",
            // another host behind a loopback-looking prefix, user info or a lookalike name
            "http://127.0.0.1.example.com/",
            "http://localhost.example.com:3000/",
            "http://127.0.0.1@example.com/",
            "http://user@127.0.0.1:5173/",
            // read differently by Chromium (backslash as slash): refused outright
            "http://example.com\\@127.0.0.1/",
            // the app's own origin and Tauri's IPC endpoint are no previews
            "http://tauri.localhost/",
            "http://ipc.localhost/core_call",
            "file:///data/data/dev.teleflock.app/",
            "content://dev.teleflock.app.fileprovider/x",
            "javascript:alert(1)",
            "blob:http://127.0.0.1:5173/0b1c",
            "http:///nohost",
            "",
        )) assertFalse(url, PreviewLinks.isLoopbackPage(url))
    }

    @Test
    fun routesNavigations() {
        val opened = "http://127.0.0.1:5173/admin/"
        assertEquals(Route.STAY, PreviewLinks.route("http://127.0.0.1:5173/next", opened))
        assertEquals(Route.STAY, PreviewLinks.route("about:blank", opened))
        assertEquals(Route.STAY, PreviewLinks.route("blob:http://127.0.0.1:5173/3f2a", opened))

        assertEquals(Route.BROWSER, PreviewLinks.route("https://docs.example.com/guide", opened))
        assertEquals(Route.BROWSER, PreviewLinks.route("http://example.com/", opened))
        assertEquals(Route.BROWSER, PreviewLinks.route("http://127.0.0.1@example.com/", opened))
        // Another tunnel's or local service's port is another site: the window keeps to its own.
        assertEquals(Route.BROWSER, PreviewLinks.route("http://127.0.0.1:49153/pricing", opened))
        assertEquals(Route.BROWSER, PreviewLinks.route("https://127.0.0.1:5173/", opened))
        // So is `localhost` at the tunnel's port: it may be ::1, where another program answers.
        assertEquals(Route.BROWSER, PreviewLinks.route("http://localhost:5173/", opened))

        for (url in listOf(
            "intent://scan/#Intent;scheme=zxing;end",
            "market://details?id=x",
            "javascript:alert(1)",
            "file:///sdcard/x.html",
            "content://media/external/images/1",
            "data:text/html,<p>x",
            "blob:https://example.com/3f2a",
            "blob:http://127.0.0.1:49153/3f2a",
            "tel:123",
            "http://example.com\\@127.0.0.1/",
        )) assertEquals(url, Route.REFUSE, PreviewLinks.route(url, opened))
    }

    @Test
    fun pagesOfOneTunnel() {
        val opened = "http://127.0.0.1:49152/"
        assertTrue(PreviewLinks.sameTunnel("http://127.0.0.1:49152/app?x=1#y", opened))
        assertTrue(PreviewLinks.sameTunnel("HTTP://127.0.0.1:49152", opened))
        for (url in listOf(
            "http://localhost:49152/",
            "http://[::1]:49152/",
            "http://127.0.0.1:49153/",
            "https://127.0.0.1:49152/",
            "http://user@127.0.0.1:49152/",
            "http://example.com:49152/",
            "about:blank",
            "",
        )) assertFalse(url, PreviewLinks.sameTunnel(url, opened))
        // A default port is a port too.
        assertTrue(PreviewLinks.sameTunnel("http://127.0.0.1:80/", "http://127.0.0.1/"))
    }

    @Test
    fun aCaptureReportsOnlyAShortAddressOfItsTunnel() {
        val opened = "http://127.0.0.1:49152/"
        assertEquals("http://127.0.0.1:49152/app?tab=2#top", PreviewLinks.reportedUrl("http://127.0.0.1:49152/app?tab=2#top", opened))
        val atTheLimit = opened + "a".repeat(2048 - opened.length)
        assertEquals(atTheLimit, PreviewLinks.reportedUrl(atTheLimit, opened))
        // The page sets its address: one too long, or anything but a page of the window's tunnel
        // (another loopback port, `localhost` too), is not passed on.
        assertEquals(opened, PreviewLinks.reportedUrl(atTheLimit + "a", opened))
        for (url in listOf(
            null,
            "about:blank",
            "blob:http://127.0.0.1:49152/3f2a",
            "http://127.0.0.1@example.com/",
            "data:text/html,<p>x",
            "http://127.0.0.1:49153/pricing",
            "http://localhost:49152/app",
        )) assertEquals(url, opened, PreviewLinks.reportedUrl(url, opened))
    }

    @Test
    fun aPageFromAnotherSiteIsNamedByItsSite() {
        val opened = "http://127.0.0.1:5173/admin/"
        // What the window may show: nothing was left.
        for (url in listOf(null, "http://127.0.0.1:5173/next?x=1#y", "HTTP://127.0.0.1:5173", "about:blank", "blob:http://127.0.0.1:5173/3f2a")) {
            assertNull(url, PreviewLinks.leftTunnel(url, opened))
        }
        // A form posted to another site, or a redirect after one: its site, not the address the page chose.
        assertEquals("https://evil.example", PreviewLinks.leftTunnel("https://evil.example/login?next=/account#top", opened))
        assertEquals("https://evil.example:8443", PreviewLinks.leftTunnel("https://127.0.0.1:5173@EVIL.example:8443/x", opened))
        // Another port, https, IPv6 loopback and `localhost` are other sites.
        assertEquals("http://127.0.0.1:49153", PreviewLinks.leftTunnel("http://127.0.0.1:49153/pricing", opened))
        assertEquals("https://127.0.0.1:5173", PreviewLinks.leftTunnel("https://127.0.0.1:5173/admin/", opened))
        assertEquals("http://[::1]:5173", PreviewLinks.leftTunnel("http://[::1]:5173/admin/", opened))
        assertEquals("http://localhost:5173", PreviewLinks.leftTunnel("http://localhost:5173/admin/", opened))
        // java.net.URI won't parse `|`, `{`, `^` or `\`: the address is cut at its path all the same,
        // where Chromium reads it (a backslash is a slash), and user info is dropped.
        assertEquals("https://evil.example", PreviewLinks.leftTunnel("https://evil.example/a|b?q={x}", opened))
        assertEquals("http://example.com", PreviewLinks.leftTunnel("http://example.com\\@127.0.0.1:5173/", opened))
        assertEquals("https://evil.example", PreviewLinks.leftTunnel("https://127.0.0.1:5173@evil.example/^", opened))
        // No host: the scheme alone.
        for ((url, site) in listOf(
            "data:text/html,<p>x" to "data:",
            "data:text/plain,hello" to "data:",
            "blob:https://evil.example/3f2a" to "blob:",
            "blob:http://127.0.0.1:49153/3f2a" to "blob:",
            "file:///sdcard/x.html" to "file:",
            "javascript:alert(1)" to "javascript:",
            "about:srcdoc" to "about:",
        )) assertEquals(url, site, PreviewLinks.leftTunnel(url, opened))
        // A long host keeps its end, the part that says whose site it is.
        val host = "a".repeat(300) + ".evil.example"
        assertEquals("https://…" + host.takeLast(PreviewLinks.MAX_SITE_HOST - 1), PreviewLinks.leftTunnel("https://$host/x", opened))
    }

    @Test
    fun whatKeepsHappeningStaysSeen() {
        val lately = PreviewLinks.Lately<String>(3000)
        assertFalse(lately.seen("https://evil.example", 10_000))
        assertTrue(lately.seen("https://evil.example", 12_999))
        // Each time counts: a page that keeps redirecting is named once, however long it keeps at it.
        assertTrue(lately.seen("https://evil.example", 15_500))
        assertFalse(lately.seen("https://other.example", 15_500))
        // Quiet for 3 s: seen afresh.
        assertFalse(lately.seen("https://evil.example", 18_500))
    }

    @Test
    fun webUrlsAreHttpWithAHost() {
        assertTrue(PreviewLinks.isWebUrl("https://example.com/a.zip"))
        assertTrue(PreviewLinks.isWebUrl("http://127.0.0.1:5173/report.pdf"))
        assertFalse(PreviewLinks.isWebUrl("blob:http://127.0.0.1:5173/3f2a"))
        assertFalse(PreviewLinks.isWebUrl("data:application/zip;base64,UEsDBA=="))
        assertFalse(PreviewLinks.isWebUrl("ftp://example.com/x"))
    }
}
