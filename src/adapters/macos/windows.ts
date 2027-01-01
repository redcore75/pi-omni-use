import { execFile } from 'node:child_process'
import type { Point } from '../../core/ports.ts'
import { OSASCRIPT } from './osascript.ts'

/**
 * 창보다 앞에 있는 창의 층, 캡처 허용, 범위를 앞에서부터 읽는다. 내용과 제목은 읽지 않는다.
 * 드라이버의 창 목록에는 제품의 빨간 표시도 섞이고 구분할 값이 없다
 */
const SCRIPT = `
ObjC.import('CoreGraphics')
function run([id]) {
  const above = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenAboveWindow, Number(id))
  return JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject(above)).map((w) => ({
    layer: w.kCGWindowLayer, alpha: w.kCGWindowAlpha, shared: w.kCGWindowSharingState !== 0,
    x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y,
    width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height,
  })))
}
`

/** 메뉴 막대와 Dock은 화면 전체 크기의 투명한 창을 이보다 높은 층에 둔다 */
const MAX_LAYER = 8

interface Above {
  layer: number
  alpha: number
  shared: boolean
  x: number
  y: number
  width: number
  height: number
}

/** 제품의 빨간 표시는 캡처에 나오지 않게 만든 창이라 shared가 아니다. 클릭과 스크롤을 막지 않으므로 뺀다 */
export function covers(above: Above[], at: Point): boolean {
  return above.some(
    (w) =>
      w.shared &&
      w.alpha > 0 &&
      w.layer >= 0 &&
      w.layer <= MAX_LAYER &&
      at.x >= w.x &&
      at.y >= w.y &&
      at.x < w.x + w.width &&
      at.y < w.y + w.height,
  )
}

/** 화면의 한 지점에서 다른 창이 이 창을 덮고 있으면 true. 읽지 못하면 거부된다 */
export function coveredMac(windowId: string, at: Point, deadlineMs: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    // 드라이버의 창 ID는 w- 뒤에 OS의 창 번호가 붙는다
    const window = /^w-(\d+)$/.exec(windowId)?.[1]
    if (!window) return reject(new Error('창 번호가 아님'))
    const args = ['-l', 'JavaScript', '-e', SCRIPT, window]
    execFile(OSASCRIPT, args, { timeout: deadlineMs }, (error, stdout) => {
      if (error) return reject(error)
      try {
        resolve(covers(JSON.parse(stdout) as Above[], at))
      } catch (cause) {
        reject(cause as Error)
      }
    })
  })
}
