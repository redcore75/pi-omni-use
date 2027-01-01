import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { pidsOfClass, releaseMouseX11 } from '../../src/adapters/x11/client.ts'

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
