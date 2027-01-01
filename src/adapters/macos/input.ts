import { execFile } from 'node:child_process'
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
