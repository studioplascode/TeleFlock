#!/usr/bin/env python3
"""The artifacts lab's WebKitGTK view (drive.ts through browser.ts): the app's page in a WebKit2 4.1
WebView, the engine of TeleFlock on Linux, driven over stdin and stdout.

Usage (on an X screen, e.g. Xvfb): webkit.py <url> <width> <height>
The window is titled tf-lab-webkit (xdotool finds it by that name) and the view fills it, so a point
of the window is the same point of the page's viewport. Once the page has loaded it prints
`{"ready": true, "userAgent": …}`, then answers each JSON line on stdin: `{"id", "js"}` runs `js` as
the body of an async function in the page's main world and prints `{"id", "value"}` (its JSON
value) or `{"id", "error"}`; `{"id", "quit": true}` closes the window.
"""
import json
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402

url, width, height = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])

window = Gtk.Window(title="tf-lab-webkit")
window.set_default_size(width, height)
window.move(0, 0)
settings = WebKit2.Settings()
settings.set_enable_developer_extras(True)
settings.set_enable_write_console_messages_to_stdout(False)
view = WebKit2.WebView.new_with_settings(settings)
window.add(view)
window.connect("destroy", Gtk.main_quit)
window.show_all()


def emit(msg):
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()


def run(body, done):
    """Runs `body` as an async function in the page; `done(value, error)`."""

    def cb(v, res):
        try:
            value = v.call_async_javascript_function_finish(res)
            done(json.loads(value.to_json(0) or "null"), None)
        except GLib.Error as e:
            done(None, e.message)

    view.call_async_javascript_function(body, -1, None, None, None, None, cb)


pending = {"buf": b""}


def command(fd, _cond):
    chunk = os.read(fd, 65536)
    if not chunk:
        Gtk.main_quit()
        return False
    pending["buf"] += chunk
    while b"\n" in pending["buf"]:
        line, pending["buf"] = pending["buf"].split(b"\n", 1)
        if not line.strip():
            continue
        msg = json.loads(line)
        cid = msg.get("id")
        if msg.get("quit"):
            emit({"id": cid, "value": True})
            Gtk.main_quit()
            return False
        run(msg["js"], lambda value, error, cid=cid: emit({"id": cid, "error": error} if error is not None else {"id": cid, "value": value}))
    return True


state = {"ready": False}


def loaded(_v, event):
    if event != WebKit2.LoadEvent.FINISHED or state["ready"]:
        return
    state["ready"] = True

    def ready(ua, error):
        emit({"ready": True, "userAgent": ua, "error": error})
        GLib.io_add_watch(sys.stdin.fileno(), GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP, command)

    run("return navigator.userAgent;", ready)


view.connect("load-changed", loaded)
view.load_uri(url)
Gtk.main()
