import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boxCenterToWindowPoint, type ImageTransform, rectCenterToWindowPoint } from '../../src/core/coordinates.ts'

const view = (scale: number, unit: 'pixel' | 'point', width = 800, height = 600): ImageTransform => ({
  cropPx: { x: 0, y: 0, width: width * scale, height: height * scale },
  captureWidthPx: width * scale,
  captureHeightPx: height * scale,
  window: { x: -1200, y: 30, width, height, unit },
})

test('T05 배율과 단위가 달라도 같은 창 기준 지점이 된다', () => {
  for (const v of [view(1, 'pixel'), view(1.5, 'pixel'), view(2, 'point')]) {
    assert.deepEqual(boxCenterToWindowPoint([400, 400, 600, 600], v), { x: 400, y: 300 })
  }
})

test('잘라 낸 이미지의 좌표는 원래 창 위치로 되돌린다', () => {
  const v = { ...view(2, 'point'), cropPx: { x: 800, y: 600, width: 400, height: 200 } }
  assert.deepEqual(boxCenterToWindowPoint([0, 0, 1000, 1000], v), { x: 500, y: 350 })
})

test('T04 뒤집힌 box, 범위 밖 box, 창 밖 지점은 거부한다', () => {
  for (const box of [
    [600, 0, 400, 10],
    [0, 9, 10, 1],
    [0, 0, 1001, 5],
    [1, 2, 3],
  ]) {
    assert.throws(() => boxCenterToWindowPoint(box, view(1, 'pixel')), { code: 'INVALID_ARGS' })
  }
  assert.throws(() => boxCenterToWindowPoint([1000, 1000, 1000, 1000], view(1, 'pixel')), { code: 'OUT_OF_BOUNDS' })
})

test('요소 중심은 음수 화면 좌표에서도 창 기준으로 바뀌고 창 밖이면 거부한다', () => {
  const window = view(1, 'pixel').window
  assert.deepEqual(rectCenterToWindowPoint({ x: -1100, y: 130, width: 20, height: 10, unit: 'pixel' }, window), {
    x: 110,
    y: 105,
  })
  assert.throws(() => rectCenterToWindowPoint({ x: 0, y: 130, width: 20, height: 10, unit: 'pixel' }, window), {
    code: 'OUT_OF_BOUNDS',
  })
  assert.throws(() => rectCenterToWindowPoint({ x: -1100, y: 130, width: 2, height: 2, unit: 'point' }, window), {
    code: 'OUT_OF_BOUNDS',
  })
})
