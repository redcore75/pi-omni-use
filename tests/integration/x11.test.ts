import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pidAtX11, pidsOfClass, pointerX11, releaseMouseX11 } from '../../src/adapters/x11/client.ts'
import { X11Indicator } from '../../src/adapters/x11/indicator.ts'
import { suspendScreenSaver } from '../../src/adapters/x11/session.ts'

/** 버튼을 실제로 누르므로 가상 화면을 쓰는 컨테이너에서만 실행한다 */
const skip = process.platform !== 'linux' || !existsSync('/.dockerenv') || !process.env.DISPLAY

const python = (code: string) => {
  const { status, stdout, stderr } = spawnSync('/usr/bin/python3', ['-c', code], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  return stdout.trim()
}
const X = `
import ctypes as c
x, t = c.CDLL('libX11.so.6'), c.CDLL('libXtst.so.6')
x.XOpenDisplay.restype = c.c_void_p
x.XDefaultRootWindow.restype = c.c_ulong
x.XDefaultRootWindow.argtypes = [c.c_void_p]
d = c.c_void_p(x.XOpenDisplay(None))
`
const press = () => python(`${X}t.XTestFakeButtonEvent(d, 1, 1, c.c_ulong(0)); x.XSync(d, 0)`)
const pointer = () =>
  python(`${X}
w, m = c.c_ulong(), c.c_uint()
a, b, e, f = c.c_int(), c.c_int(), c.c_int(), c.c_int()
r = c.byref
x.XQueryPointer(d, c.c_ulong(x.XDefaultRootWindow(d)), r(w), r(w), r(a), r(b), r(e), r(f), r(m))
print(a.value, b.value, bool(m.value & 0x100))`)

test('X11에서 눌린 채 남은 왼쪽 버튼을 그 자리에서 뗀다', { skip }, async (t) => {
  t.after(() => releaseMouseX11(process.env, 3000))
  const before = pointer()
  const { x, y } = await pointerX11(process.env, 3000)
  assert.ok(before.startsWith(`${x} ${y} `))
  assert.match(before, /False$/)
  assert.equal(await releaseMouseX11(process.env, 3000), true)
  press()
  assert.equal(pointer(), before.replace('False', 'True'))
  assert.equal(await releaseMouseX11(process.env, 3000), true)
  assert.equal(pointer(), before)
})

test('X11에 없는 WM_CLASS는 빈 결과이고, 인증 값이 없으면 실패한다', { skip }, async () => {
  assert.equal((await pidsOfClass(process.env, 'no-such-app', 3000)).size, 0)
  const env = { DISPLAY: process.env.DISPLAY, XAUTHORITY: '/nonexistent' }
  await assert.rejects(pidsOfClass(env, 'no-such-app', 3000))
  assert.equal(await releaseMouseX11(env, 3000), false)
})

test('X11에서 어느 지점의 입력을 받을 창의 프로세스를 읽는다', { skip }, async (t) => {
  const child = spawn('/usr/bin/python3', ['-c', WINDOW], { stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => child.kill())
  await once(child.stdout, 'data')
  const at = (x: number, y: number) => pidAtX11(process.env, { x, y }, 3000)
  assert.equal(await at(350, 300), child.pid)
  assert.notEqual(await at(5, 700), child.pid)
  child.stdin.write('hide\n')
  await sleep(500)
  assert.notEqual(await at(350, 300), child.pid)
})

/** 표준 입력의 명령으로 옮기고 숨기는 초록 창. 첫 줄에 창 번호를 적는다 */
const WINDOW = `
import sys, gi
gi.require_version('Gtk', '3.0'); gi.require_version('GdkX11', '3.0')
from gi.repository import Gtk, Gdk, GdkX11, GLib
w = Gtk.Window(title='omni'); w.set_default_size(300, 200); w.move(200, 200)
css = Gtk.CssProvider(); css.load_from_data(b'window { background: #00ff00 }')
w.get_style_context().add_provider(css, 800)
w.show_all()
def read(source, _):
    line = source.readline().split()
    if not line: Gtk.main_quit(); return False
    if line[0] == 'move': w.move(int(line[1]), int(line[2]))
    if line[0] == 'hide': w.iconify()
    if line[0] == 'show': w.deiconify()
    return True
GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, read)
GLib.timeout_add(500, lambda: print(w.get_window().get_xid(), flush=True))
Gtk.main()`
/** 화면에서 빨간 점의 수와 범위 */
const red = () => {
  const out = python(`
import gi
gi.require_version('Gdk', '3.0')
from gi.repository import Gdk
r = Gdk.get_default_root_window()
p = Gdk.pixbuf_get_from_window(r, 0, 0, r.get_width(), r.get_height())
b, s, n = p.get_pixels(), p.get_rowstride(), p.get_n_channels()
f = [(x, y) for y in range(p.get_height()) for x in range(p.get_width()) if b[y*s+x*n:y*s+x*n+3] == b'\\xff\\0\\0']
xs, ys = [q[0] for q in f] or [0], [q[1] for q in f] or [0]
print(len(f), min(xs), min(ys), max(xs), max(ys))`)
  const [count, left, top, right, bottom] = out.split(' ').map(Number) as [number, number, number, number, number]
  return { count, left, top, right, bottom }
}

test('X11의 빨간 표시는 창을 따라다니고, 입력을 받지 않고, 끝나면 사라진다', { skip }, async (t) => {
  const child = spawn('/usr/bin/python3', ['-c', WINDOW], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const window = String((await once(child.stdout, 'data'))[0]).trim()
  const tell = async (line: string) => {
    child.stdin.write(`${line}\n`)
    await sleep(500)
  }
  assert.equal(red().count, 0)
  const mark = await X11Indicator.start(process.env, window)
  assert.ok(mark)
  t.after(() => mark.stop())
  await sleep(200)
  const first = red()
  assert.ok(first.count > 4000, JSON.stringify(first))

  await tell('move 500 300')
  const moved = red()
  assert.ok(Math.abs(moved.left - first.left - 300) <= 2 && Math.abs(moved.top - first.top - 100) <= 2)

  // 화살표는 잠깐만 보인다
  await mark.point({ x: 600, y: 400 })
  assert.ok(red().count > moved.count + 200)
  await sleep(2200)
  assert.equal(red().count, moved.count)

  // 테두리 위에서도 아래 창이 입력을 받는다
  const shapes = python(`${X}
e = c.CDLL('libXext.so.6')
e.XShapeGetRectangles.restype = c.c_void_p
w, kids, n = c.c_ulong(), c.POINTER(c.c_ulong)(), c.c_uint()
x.XQueryTree(d, c.c_ulong(x.XDefaultRootWindow(d)), c.byref(w), c.byref(w), c.byref(kids), c.byref(n))
m, o = c.c_int(), c.c_int()
def empty(k):
    e.XShapeGetRectangles(d, c.c_ulong(k), 2, c.byref(m), c.byref(o))
    return m.value == 0
print(sum(empty(kids[i]) for i in range(n.value)))`)
  assert.equal(shapes, '6')

  await tell('hide')
  assert.equal(red().count, 0)
  await tell('show')
  assert.equal(red().count, moved.count)
  await mark.stop()
  await sleep(200)
  assert.equal(red().count, 0)
  assert.equal(mark.ended, true)
})

test('X11에 없는 창에는 표시하지 못한다', { skip }, async () => {
  assert.equal(await X11Indicator.start(process.env, '1'), undefined)
  assert.equal(await X11Indicator.start({ DISPLAY: 'remote:0' }, '1'), undefined)
})

test('X11의 화면 꺼짐을 미루고 되돌린다', { skip }, async () => {
  const saver = await suspendScreenSaver(process.env)
  saver.close()
  await assert.rejects(suspendScreenSaver({ DISPLAY: ':0/x' }))
})
