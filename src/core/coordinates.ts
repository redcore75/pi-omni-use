import { CuError } from './errors.ts'
import type { Point, Rect } from './ports.ts'

/** 모델에 보낸 이미지가 캡처의 어느 부분인지. 창 기준 좌표를 되찾는 데 필요한 값만 저장한다 */
export interface ImageTransform {
  /** 원본 캡처에서 잘라 낸 영역(물리 픽셀) */
  cropPx: { x: number; y: number; width: number; height: number }
  captureWidthPx: number
  captureHeightPx: number
  window: Rect
}

export type Box = readonly number[]

function checked(box: Box, name: string): [number, number, number, number] {
  const [x1, y1, x2, y2] = box
  if (box.length !== 4 || x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
    throw new CuError('INVALID_ARGS', `${name} is [x1, y1, x2, y2]`)
  }
  // 순서를 추측해 고치면 엉뚱한 곳을 누를 수 있다
  if (x1 > x2 || y1 > y2 || box.some((v) => v < 0 || v > 1000))
    throw new CuError('INVALID_ARGS', `${name} needs x1 <= x2, y1 <= y2 and values from 0 to 1000`)
  return [x1, y1, x2, y2]
}

/** 0~1000 정규화 box의 중심을 창 왼쪽 위 기준 좌표로 바꾼다. 단위는 창 bounds와 같다. */
export function boxCenterToWindowPoint(box: Box, view: ImageTransform): Point {
  const [x1, y1, x2, y2] = checked(box, 'box')
  const { cropPx, window } = view
  const xPx = cropPx.x + ((x1 + x2) / 2000) * cropPx.width
  const yPx = cropPx.y + ((y1 + y2) / 2000) * cropPx.height
  const point = {
    x: Math.round((xPx * window.width) / view.captureWidthPx),
    y: Math.round((yPx * window.height) / view.captureHeightPx),
  }
  assertInside(point, window)
  return point
}

/** 이보다 작게 자른 이미지는 모델이 읽을 수 없다 */
const MIN_CROP_PX = 16

/** 모델이 본 이미지에서 고른 영역을 원본 캡처의 픽셀로 바꾼다. 이미 자른 이미지에서 고르면 그 안에서 다시 자른다 */
export function cropTo(region: Box, seen: ImageTransform['cropPx']): ImageTransform['cropPx'] {
  const [x1, y1, x2, y2] = checked(region, 'region')
  const x = seen.x + Math.floor((x1 / 1000) * seen.width)
  const y = seen.y + Math.floor((y1 / 1000) * seen.height)
  const width = seen.x + Math.ceil((x2 / 1000) * seen.width) - x
  const height = seen.y + Math.ceil((y2 / 1000) * seen.height) - y
  if (width < MIN_CROP_PX || height < MIN_CROP_PX) throw new CuError('INVALID_ARGS', 'region is too small')
  return { x, y, width, height }
}

/** 화면 기준 사각형의 중심을 창 기준 좌표로 바꾼다 */
export function rectCenterToWindowPoint(rect: Rect, window: Rect): Point {
  if (rect.unit !== window.unit) throw new CuError('OUT_OF_BOUNDS', '좌표 단위가 다릅니다')
  const point = {
    x: Math.round(rect.x - window.x + rect.width / 2),
    y: Math.round(rect.y - window.y + rect.height / 2),
  }
  assertInside(point, window)
  return point
}

/** 조작할 자리를 사용자에게 보일 화면 좌표. 알 수 없거나 창 밖이면 없다 */
export function screenPoint(at: Rect | Point | undefined, window: Rect): Point | undefined {
  if (!at) return undefined
  if ('width' in at) {
    if (at.unit !== window.unit || at.width <= 0 || at.height <= 0) return undefined
    const x = Math.round(at.x + at.width / 2)
    const y = Math.round(at.y + at.height / 2)
    const inside = x >= window.x && y >= window.y && x < window.x + window.width && y < window.y + window.height
    return inside ? { x, y } : undefined
  }
  return { x: Math.round(window.x + at.x), y: Math.round(window.y + at.y) }
}

/** 창 테두리로 동작할 수 있는 폭. 여기를 두 번 누르면 macOS는 창을 늘린다(G22) */
const EDGE = 5

/** 드라이버는 요소의 중심을 누른다. 창 끝에 걸친 요소의 중심이 테두리에 닿으면 거부한다. 좌표를 모르면 막지 않는다 */
export function assertClickable(rect: Rect | undefined, window: Rect): void {
  if (!rect || rect.unit !== window.unit || rect.width <= 0 || rect.height <= 0) return
  const x = rect.x + rect.width / 2 - window.x
  const y = rect.y + rect.height / 2 - window.y
  const inside = x >= EDGE && y >= EDGE && x <= window.width - EDGE && y <= window.height - EDGE
  if (!inside) throw new CuError('OUT_OF_BOUNDS')
}

function assertInside(point: Point, window: Rect): void {
  const inside = point.x >= 0 && point.y >= 0 && point.x < window.width && point.y < window.height
  if (!inside || !Number.isFinite(point.x + point.y)) throw new CuError('OUT_OF_BOUNDS')
}
