#!/usr/bin/env python3
"""The scroll lab in WebKitGTK (the engine of TeleFlock on Linux; macOS's WKWebView is WebKit too).

Loads the app in a WebKit2 WebView (run it under Xvfb: jiggle.ts does), waits for the session
transcript, injects probe.js and prints `__scrollLab.run(...)`'s result as one JSON line.
Usage: webkit.py <url> <width> <height> <probe.js> <run options as JSON> [<page options as JSON>]
Page options: `animations` false turns GTK's animations off (WebKitGTK then reports
`prefers-reduced-motion: reduce`); `script` runs in the page before its own scripts, at every load.
"""
import json
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402

url, width, height, probe_path, opts = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5]
page = json.loads(sys.argv[6]) if len(sys.argv) > 6 else {}
probe = open(probe_path, encoding="utf-8").read()

if page.get("animations") is False:
    Gtk.Settings.get_default().set_property("gtk-enable-animations", False)
window = Gtk.Window()
window.set_default_size(width, height)
settings = WebKit2.Settings()
settings.set_enable_developer_extras(True)
settings.set_enable_write_console_messages_to_stdout(False)
content = WebKit2.UserContentManager()
if page.get("script"):
    content.add_script(WebKit2.UserScript.new(page["script"], WebKit2.UserContentInjectedFrames.TOP_FRAME, WebKit2.UserScriptInjectionTime.START, None, None))
view = WebKit2.WebView(settings=settings, user_content_manager=content)
window.add(view)
window.connect("destroy", Gtk.main_quit)
window.show_all()
out = {"result": None}


def finish(result):
    out["result"] = result
    Gtk.main_quit()


def call(body, done):
    """Runs `body` as an async function in the page and hands its JSON-able result to `done`."""

    def cb(v, res):
        try:
            value = v.call_async_javascript_function_finish(res)
            done(json.loads(value.to_json(0) or "null"))
        except GLib.Error as e:
            done({"error": e.message})

    view.call_async_javascript_function(body, -1, None, None, None, None, cb)


def started(_v, event):
    if event != WebKit2.LoadEvent.FINISHED:
        return
    wait = 'for (let i = 0; i < 120; i++) { if (document.querySelector(\'[role="log"][aria-label="Transcript"] [data-row-id]\')) break; await new Promise((r) => setTimeout(r, 500)); } await new Promise((r) => setTimeout(r, 2500)); return navigator.userAgent;'

    def ready(ua):
        run = probe + f"\nreturn await window.__scrollLab.run({opts});"
        call(run, lambda r: finish({"engine": "webkit", "userAgent": ua, **(r if isinstance(r, dict) else {"result": r})}))

    call(wait, ready)


view.connect("load-changed", started)
view.load_uri(url)
GLib.timeout_add_seconds(600, lambda: finish({"error": "timed out"}))
Gtk.main()
print(json.dumps(out["result"]), flush=True)
