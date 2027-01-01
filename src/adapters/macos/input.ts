import { execFile } from 'node:child_process'
import type { Point } from '../../core/ports.ts'
import { OSASCRIPT } from './osascript.ts'

/**
 * 왼쪽 버튼이 눌려 있을 때만 그 자리에서 뗀다. 누르거나 옮기지 않는다.
 * 드라이버에 해제 명령이 없어(드라이버 매핑 G1) macOS에 들어 있는 osascript로 보낸다.
 */
const SCRIPT = `
ObjC.import('CoreGraphics')
const held = () => $.CGEventSourceButtonState($.kCGEventSourceStateCombinedSessionState, $.kCGMouseButtonLeft)
if (held()) {
  const at = $.CGEventGetLocation($.CGEventCreate($()))
  const up = $.CGEventCreateMouseEvent($(), $.kCGEventLeftMouseUp, at, $.kCGMouseButtonLeft)
  $.CGEventPost($.kCGHIDEventTap, up)
  delay(0.1)
}
held() ? 'held' : 'free'
`

/** 끝난 뒤 버튼이 떼어져 있으면 true */
export function releaseMouse(deadlineMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const args = ['-l', 'JavaScript', '-e', SCRIPT]
    execFile(OSASCRIPT, args, { timeout: deadlineMs }, (error, stdout) => resolve(!error && stdout.trim() === 'free'))
  })
}

/** 위치만 읽는다. 읽는 데는 손쉬운 사용 권한이 필요 없다 */
const POINTER = `
ObjC.import('CoreGraphics')
const { x, y } = $.CGEventGetLocation($.CGEventCreate($()))
x + ' ' + y
`

export function pointerMac(deadlineMs: number): Promise<Point> {
  return new Promise((resolve, reject) => {
    execFile(OSASCRIPT, ['-l', 'JavaScript', '-e', POINTER], { timeout: deadlineMs }, (error, stdout) => {
      const [x = NaN, y = NaN] = stdout.trim().split(' ').map(Number)
      if (error || !Number.isFinite(x + y)) reject(error ?? new Error('마우스 위치를 읽지 못함'))
      else resolve({ x, y })
    })
  })
}
