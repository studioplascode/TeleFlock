#!/usr/bin/env python3
"""MobileFit's WebKitGTK engine: one WebView driven by JSON lines on stdin (audit.ts runs it under Xvfb).

WebKit's own text-only zoom stands in for Android WebView's text zoom: `zoom-text-only` with the
zoom level as the scale multiplies every font size and line height and leaves boxes alone.

Commands (one JSON object per line, answered by one line with the same "id"):
  open      {ua, w, h, init}   a fresh ephemeral view (no storage carried over) with `init` run at document start
  load      {url}              navigates and answers once the load finished
  run       {body}             runs `body` as an async function in the page; answers {value} or {error}
  viewport  {w, h}             resizes the view
  zoom      {s}                text zoom (1 = none)
  shot      {path, clip?}      PNG of the view, or of `clip` {x, y, w, h} (CSS px)
  quit
"""
import json
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import Gdk, GLib, Gtk, WebKit2  # noqa: E402

# Phones animate less in an audit: the page sees prefers-reduced-motion.
Gtk.Settings.get_default().set_property("gtk-enable-animations", False)
# No hinting (Chromium runs with --font-render-hinting=none): hinted glyph advances snap to whole
# pixels, so text widths would grow by steps rather than by the zoom.
Gtk.Settings.get_default().set_property("gtk-xft-hinting", 0)
Gtk.Settings.get_default().set_property("gtk-xft-hintstyle", "hintnone")

state = {"window": None, "view": None, "load": None}


def reply(msg_id, **kw):
    sys.stdout.write(json.dumps({"id": msg_id, **kw}) + "\n")
    sys.stdout.flush()


def open_view(msg):
    if state["window"] is not None:
        state["window"].destroy()
    window = Gtk.Window()
    window.set_decorated(False)
    window.set_default_size(msg["w"], msg["h"])
    window.move(0, 0)
    ucm = WebKit2.UserContentManager()
    if msg.get("init"):
        ucm.add_script(WebKit2.UserScript.new(msg["init"], WebKit2.UserContentInjectedFrames.TOP_FRAME, WebKit2.UserScriptInjectionTime.START, None, None))
    view = WebKit2.WebView(is_ephemeral=True, user_content_manager=ucm)
    settings = view.get_settings()
    settings.set_enable_developer_extras(True)
    settings.set_enable_write_console_messages_to_stdout(False)
    settings.set_zoom_text_only(True)
    if msg.get("ua"):
        settings.set_user_agent(msg["ua"])
    view.connect("load-changed", on_load)
    window.add(view)
    window.show_all()
    window.resize(msg["w"], msg["h"])
    state["window"], state["view"] = window, view
    GLib.timeout_add(300, lambda: reply(msg["id"], ok=True) and False)


def on_load(_view, event):
    if event == WebKit2.LoadEvent.FINISHED and state["load"] is not None:
        msg_id = state["load"]
        state["load"] = None
        reply(msg_id, ok=True)


def run(msg):
    def done(view, res):
        try:
            value = view.call_async_javascript_function_finish(res)
            text = value.to_json(0) if value is not None else "null"
            reply(msg["id"], value=json.loads(text or "null"))
        except GLib.Error as e:
            reply(msg["id"], error=e.message)
        except Exception as e:  # noqa: BLE001
            reply(msg["id"], error=str(e))

    state["view"].call_async_javascript_function(msg["body"], -1, None, None, None, None, done)


def viewport(msg):
    state["window"].resize(msg["w"], msg["h"])

    def check(tries=[0]):
        alloc = state["view"].get_allocation()
        tries[0] += 1
        if (alloc.width == msg["w"] and alloc.height == msg["h"]) or tries[0] > 60:
            GLib.timeout_add(150, lambda: reply(msg["id"], ok=True, w=alloc.width, h=alloc.height) and False)
            return False
        return True

    GLib.timeout_add(30, check)


def shot(msg):
    win = state["window"].get_window()
    alloc = state["view"].get_allocation()
    clip = msg.get("clip") or {"x": 0, "y": 0, "w": alloc.width, "h": alloc.height}
    x = max(0, int(clip["x"]))
    y = max(0, int(clip["y"]))
    w = max(1, min(int(clip["w"]), alloc.width - x))
    h = max(1, min(int(clip["h"]), alloc.height - y))
    pb = Gdk.pixbuf_get_from_window(win, x, y, w, h)
    if pb is None:
        reply(msg["id"], error="no pixels")
        return
    pb.savev(msg["path"], "png", [], [])
    reply(msg["id"], ok=True)


def handle(msg):
    cmd = msg.get("cmd")
    try:
        if cmd == "open":
            open_view(msg)
        elif cmd == "load":
            state["load"] = msg["id"]
            state["view"].load_uri(msg["url"])
        elif cmd == "run":
            run(msg)
        elif cmd == "viewport":
            viewport(msg)
        elif cmd == "zoom":
            state["view"].set_zoom_level(float(msg["s"]))
            GLib.timeout_add(100, lambda: reply(msg["id"], ok=True) and False)
        elif cmd == "shot":
            # a frame after whatever just changed
            GLib.timeout_add(60, lambda: shot(msg) and False)
        elif cmd == "quit":
            reply(msg["id"], ok=True)
            Gtk.main_quit()
        else:
            reply(msg.get("id"), error=f"unknown command {cmd}")
    except Exception as e:  # noqa: BLE001
        reply(msg.get("id"), error=str(e))


buf = {"text": ""}
os.set_blocking(sys.stdin.fileno(), False)
reader = os.fdopen(sys.stdin.fileno(), "r", closefd=False)


def on_fd(_fd, _cond):
    try:
        data = reader.read()
    except (BlockingIOError, TypeError):
        return True
    if data is None:
        return True
    if data == "":
        Gtk.main_quit()
        return False
    buf["text"] += data
    while "\n" in buf["text"]:
        line, buf["text"] = buf["text"].split("\n", 1)
        if line.strip():
            handle(json.loads(line))
    return True


GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, sys.stdin.fileno(), GLib.IOCondition.IN | GLib.IOCondition.HUP, on_fd)
sys.stdout.write(json.dumps({"id": 0, "ready": True}) + "\n")
sys.stdout.flush()
Gtk.main()
