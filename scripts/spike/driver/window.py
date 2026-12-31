"""드라이버 시험(A-3)의 X11용 창. 드라이버와 별개로 실제로 일어난 일을 기록한다.

window.ps1, window.swift와 같은 state.json과 command.json을 쓴다. 좌표는 물리 픽셀이다.
"""

import ctypes
import json
import os
import sys
import time
import traceback

os.environ["GDK_BACKEND"] = "x11"
import gi

gi.require_version("Gdk", "3.0")
gi.require_version("Gtk", "3.0")
gi.require_version("GdkX11", "3.0")
from gi.repository import Gdk, GdkX11, GLib, Gtk  # noqa: E402,F401

APP_NAME = "omni-driver-trial"
layout_path, folder, parent = sys.argv[1], sys.argv[2], int(sys.argv[3])
hidden = "--hidden" in sys.argv
with open(layout_path, encoding="utf-8") as f:
    layout = json.load(f)
items = {i["id"]: i for i in layout["items"]}

GLib.set_prgname(APP_NAME)
Gdk.set_program_class(APP_NAME)
widgets = {}
S = {"tick": 0, "command": 0, "clicks": {}, "keys": [], "drops": 0, "doubleClicks": 0, "coverClicks": 0}
cover = None

CSS = b"""
button, entry { padding: 0; min-height: 0; min-width: 0; }
.mark { background: #ff00ff; }
.cover { background: khaki; }
* { font-size: 15px; }
"""


def named(widget, text):
    widget.get_accessible().set_name(text)
    return widget


def on_click(_button, key):
    S["clicks"][key] = S["clicks"].get(key, 0) + 1
    if key == "slow":
        time.sleep(4)


def make_button(key, text):
    button = named(Gtk.Button(label=text), text)
    button.connect("clicked", on_click, key)
    return button


def on_double_click(*_):
    S["doubleClicks"] += 1


def make_list(text):
    box = named(Gtk.ListBox(activate_on_single_click=False), text)
    for n in range(1, 61):
        name = f"{text} {n:02d}"
        row = named(Gtk.ListBoxRow(), name)
        row.add(Gtk.Label(label=name, xalign=0))
        box.add(row)
    box.connect("row-activated", on_double_click)
    return box


def scrolled(child):
    outer = Gtk.ScrolledWindow(overlay_scrolling=False)
    outer.add(child)
    return outer


def place(key, widget):
    x, y, width, height = items[key]["rect"]
    widget.set_size_request(width, height)
    fixed.put(widget, x, y)
    widgets[key] = widget


def on_key(_window, event):
    names = [Gdk.keyval_name(event.keyval).upper()]
    for mask, name in ((Gdk.ModifierType.CONTROL_MASK, "Control"), (Gdk.ModifierType.SHIFT_MASK, "Shift")):
        if event.state & mask:
            names.append(name)
    if len(S["keys"]) < 50:
        S["keys"].append(", ".join(names))
    return False


def on_grab_release(_widget, event):
    r, scale = screen_rect("drop"), window.get_scale_factor()
    x, y = event.x_root * scale, event.y_root * scale
    if r["x"] <= x < r["x"] + r["width"] and r["y"] <= y < r["y"] + r["height"]:
        S["drops"] += 1
    return False


def client_rect():
    scale = window.get_scale_factor()
    _, x, y = window.get_window().get_origin()
    return {"x": x * scale, "y": y * scale, "width": layout["width"] * scale, "height": layout["height"] * scale}


def screen_rect(key):
    client, scale, widget = client_rect(), window.get_scale_factor(), widgets[key]
    x, y, width, height = items[key]["rect"]
    if widget.get_mapped():
        x, y = widget.translate_coordinates(window, 0, 0)
        width, height = widget.get_allocated_width(), widget.get_allocated_height()
    return {
        "x": client["x"] + x * scale,
        "y": client["y"] + y * scale,
        "width": width * scale,
        "height": height * scale,
    }


def pointer():
    seat = Gdk.Display.get_default().get_default_seat()
    _, x, y, mask = Gdk.get_default_root_window().get_device_position(seat.get_pointer())
    M = Gdk.ModifierType
    codes = [(M.BUTTON1_MASK, 1), (M.BUTTON3_MASK, 2), (M.BUTTON2_MASK, 4), (M.SHIFT_MASK, 16)]
    codes += [(M.CONTROL_MASK, 17), (M.MOD1_MASK, 18), (M.MOD4_MASK, 91)]
    scale = window.get_scale_factor()
    return {"x": x * scale, "y": y * scale}, [code for bit, code in codes if mask & bit]


def release_held():
    """뒷정리용. 제품의 버튼 해제와 다른 방법(libXtst)을 쓴다."""
    x11, xtst = ctypes.CDLL("libX11.so.6"), ctypes.CDLL("libXtst.so.6")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    display = ctypes.c_void_p(x11.XOpenDisplay(None))
    x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    buttons = {1: 1, 2: 3, 4: 2}
    keys = {16: (0xFFE1, 0xFFE2), 17: (0xFFE3, 0xFFE4), 18: (0xFFE9, 0xFFEA), 91: (0xFFEB, 0xFFEC)}
    for code in pointer()[1]:
        if code in buttons:
            xtst.XTestFakeButtonEvent(display, buttons[code], 0, ctypes.c_ulong(0))
        for symbol in keys.get(code, ()):
            xtst.XTestFakeKeyEvent(display, x11.XKeysymToKeycode(display, symbol), 0, ctypes.c_ulong(0))
    x11.XSync(display, 0)
    x11.XCloseDisplay(display)


def swap(text):
    widgets["swap"].destroy()
    place("swap", make_button("swap", text))
    if not hidden:
        widgets["swap"].show()


def on_cover_press(*_):
    S["coverClicks"] += 1


def remove_cover():
    global cover
    if cover:
        cover.destroy()
        cover = None


def show_cover():
    global cover
    remove_cover()
    r, scale = screen_rect("save"), window.get_scale_factor()
    cover = Gtk.Window(type=Gtk.WindowType.POPUP, title="cover")
    cover.get_style_context().add_class("cover")
    cover.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
    cover.connect("button-press-event", on_cover_press)
    cover.move(r["x"] // scale - 10, r["y"] // scale - 10)
    cover.set_default_size(r["width"] // scale + 20, r["height"] // scale + 20)
    cover.show_all()


def reset():
    remove_cover()
    window.deiconify()
    swap(items["swap"]["text"])
    S.update(clicks={}, keys=[], drops=0, doubleClicks=0, coverClicks=0)
    widgets["name"].set_text("")
    body.get_buffer().set_text("")
    trial_list.unselect_all()
    widgets["list"].get_vadjustment().set_value(0)


def run_command(name):
    if name == "reset":
        reset()
    elif name == "swap-same":
        swap(items["swap"]["text"])
    elif name == "swap-other":
        swap(items["saveAs"]["text"])
    elif name == "minimize":
        window.iconify()
    elif name == "cover":
        show_cover()
    elif name == "focus-body":
        window.present_with_time(GdkX11.x11_get_server_time(window.get_window()))
        body.grab_focus()
    elif name == "release":
        release_held()
    elif name == "close":
        Gtk.main_quit()
    elif name not in ("ime-native", "ime-alpha"):  # 한글 입력기는 시험하지 않는다. 상태가 none으로 남는다
        raise ValueError(f"unknown command: {name}")


def active_window():
    active = Gdk.Screen.get_default().get_active_window()
    return active.get_xid() if active else 0


def write_state():
    S["tick"] += 1
    cursor, held = pointer()
    active, buffer = active_window(), body.get_buffer()
    first = trial_list.get_row_at_index(0)
    row = max(1, first.get_allocated_height())
    state = {
        **S,
        "pid": os.getpid(),
        "visible": window.get_mapped(),
        "foreground": active == window.get_window().get_xid(),
        "foregroundId": active,
        "dpi": 96 * window.get_scale_factor(),
        "cursor": cursor,
        "held": held,
        "ime": "none",
        "name": widgets["name"].get_text(),
        "body": buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), True),
        "passwordChanged": widgets["password"].get_text() != layout["password"],
        "listTop": int(widgets["list"].get_vadjustment().get_value() // row),
        "client": client_rect(),
        "rects": {key: screen_rect(key) for key in widgets},
    }
    path = os.path.join(folder, "state.json")
    with open(path + ".new", "w", encoding="utf-8") as f:
        json.dump(state, f)
    os.replace(path + ".new", path)


def parent_alive():
    try:
        os.kill(parent, 0)
        return True
    except ProcessLookupError:
        return False


def tick():
    try:
        if not parent_alive():
            Gtk.main_quit()
            return False
        try:
            with open(os.path.join(folder, "command.json"), encoding="utf-8") as f:
                request = json.load(f)
        except (FileNotFoundError, ValueError):
            request = None
        if request and request["id"] > S["command"]:
            run_command(request["name"])
            S["command"] = request["id"]
        write_state()
        return True
    except Exception:
        with open(os.path.join(folder, "error.txt"), "w", encoding="utf-8") as f:
            f.write(traceback.format_exc())
        Gtk.main_quit()
        return False


provider = Gtk.CssProvider()
provider.load_from_data(CSS)
Gtk.StyleContext.add_provider_for_screen(
    Gdk.Screen.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
)
window = Gtk.Window(title=layout["title"], resizable=False)
window.connect("destroy", lambda *_: Gtk.main_quit())
window.connect("key-press-event", on_key)
fixed = Gtk.Fixed()
fixed.set_size_request(layout["width"], layout["height"])
window.add(fixed)

for item in layout["items"]:
    kind, text = item["kind"], item["text"]
    if kind == "button":
        place(item["id"], make_button(item["id"], text))
    elif kind == "list":
        trial_list = make_list(text)
        place(item["id"], scrolled(trial_list))
    elif kind == "multiline":
        body = named(Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR), text)
        place(item["id"], scrolled(body))
    else:
        entry = named(Gtk.Entry(), text)
        if kind == "password":
            entry.set_visibility(False)
            entry.set_text(layout["password"])
        place(item["id"], entry)
widgets["grab"].connect("button-release-event", on_grab_release)

# 캡처의 픽셀과 실제 좌표를 맞춰 볼 표시점
for x, y in ((0, 0), (layout["width"] - 12, layout["height"] - 12)):
    mark = Gtk.EventBox()
    mark.get_style_context().add_class("mark")
    mark.set_size_request(12, 12)
    fixed.put(mark, x, y)

window.move(60, 40)
if hidden:
    window.realize()
else:
    window.show_all()
GLib.timeout_add(100, tick)
Gtk.main()
