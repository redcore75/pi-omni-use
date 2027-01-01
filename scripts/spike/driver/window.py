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
S = {"tick": 0, "command": 0, "clicks": {}, "keys": [], "drops": 0, "doubleClicks": 0, "coverClicks": 0, "late": False}
cover = None
extras = []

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
    if key == "save" and S["late"]:
        S["late"] = False
        GLib.timeout_add(1000, lambda: swap(items["saveAs"]["text"]))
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


def resize(height):
    """내용은 그대로 두고 창의 높이만 바꾼다"""
    viewport.set_size_request(layout["width"], height)
    window.resize(layout["width"], height)


def remove_extras():
    while extras:
        extras.pop().destroy()
    if not hidden:
        widgets["password"].show()


def draw_canvas(widget, context):
    """접근성 트리에 나타나지 않는 버튼을 그린다"""
    context.set_source_rgb(0.1, 0.4, 0.9)
    context.rectangle(20, 20, 120, 50)
    context.fill()


def on_canvas_press(_widget, event):
    if 20 <= event.x <= 140 and 20 <= event.y <= 70:
        on_click(None, "canvas")


def open_dialog(*_):
    dialog = Gtk.Dialog(title="확인 창", transient_for=window, modal=True)
    extras.append(dialog)
    accept = make_button("dialog", "확인했음")
    accept.connect("clicked", lambda *_: dialog.hide())
    dialog.get_content_area().add(accept)
    dialog.show_all()


def show_extras():
    """메뉴, 모달, 접근성 정보가 없는 그림. 기본 배치를 바꾸지 않도록 부를 때만 만든다"""
    # 암호 입력란이 보이면 제품이 화면을 캡처하지 않는다
    widgets["password"].hide()
    menu = Gtk.Menu()
    entry = Gtk.MenuItem(label="메뉴 항목")
    entry.connect("activate", on_click, "menu")
    menu.add(entry)
    menu.show_all()
    opener = named(Gtk.MenuButton(label="메뉴", popup=menu), "메뉴")
    dialog = named(Gtk.Button(label="대화 상자"), "대화 상자")
    dialog.connect("clicked", open_dialog)
    canvas = Gtk.DrawingArea()
    canvas.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
    canvas.connect("draw", draw_canvas)
    canvas.connect("button-press-event", on_canvas_press)
    for widget, (x, y, width, height) in (
        (opener, (610, 350, 110, 40)),
        (dialog, (740, 350, 110, 40)),
        (canvas, (610, 410, 160, 90)),
    ):
        widget.set_size_request(width, height)
        fixed.put(widget, x, y)
        extras.append(widget)
        widget.show()


def reset():
    remove_cover()
    window.deiconify()
    swap(items["swap"]["text"])
    remove_extras()
    resize(layout["height"])
    S.update(clicks={}, keys=[], drops=0, doubleClicks=0, coverClicks=0, late=False)
    widgets["name"].set_max_length(0)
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
    elif name == "duplicate":
        swap(items["save"]["text"])
    elif name == "limit":
        widgets["name"].set_max_length(3)
    elif name == "late":
        S["late"] = True
    elif name == "shrink":
        # 놓기 버튼의 중간에서 자른다
        resize(490)
    elif name == "extras":
        show_extras()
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
# 창을 줄이면 아래가 잘리도록 스크롤 막대가 없는 영역에 넣는다
viewport = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.EXTERNAL, vscrollbar_policy=Gtk.PolicyType.EXTERNAL)
viewport.set_size_request(layout["width"], layout["height"])
viewport.add(fixed)
window.add(viewport)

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
