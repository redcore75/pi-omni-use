import assert from 'node:assert/strict'
import { test } from 'node:test'
import { arrowRows, frameSides } from '../../src/adapters/x11/indicator.ts'

const screen = { width: 1000, height: 800 }

test('테두리는 창 바깥에 두고, 화면을 벗어나는 쪽만 안에 그린다', () => {
  assert.deepEqual(frameSides({ x: 100, y: 50, width: 200, height: 100 }, screen), [
    { x: 94, y: 44, width: 212, height: 6 },
    { x: 94, y: 150, width: 212, height: 6 },
    { x: 94, y: 44, width: 6, height: 112 },
    { x: 300, y: 44, width: 6, height: 112 },
  ])
  const full = frameSides({ x: 0, y: 0, width: 1000, height: 800 }, screen)
  for (const { x, y, width, height } of full) {
    assert.ok(x >= 0 && y >= 0 && x + width <= 1000 && y + height <= 800)
  }
})

test('화면 밖으로 나간 창에도 크기가 0인 테두리를 만들지 않는다', () => {
  for (const side of frameSides({ x: 1200, y: 900, width: 50, height: 50 }, screen)) {
    assert.ok(side.width > 0 && side.height > 0)
  }
})

test('화살표의 흰 테두리가 빨간 모양을 감싼다', () => {
  const area = (rows: { width: number }[]) => rows.reduce((sum, { width }) => sum + width, 0)
  const [white, red] = [arrowRows(2), arrowRows(0)]
  assert.ok(red.length > 30 && area(white) > area(red))
  for (const row of red) {
    assert.ok(white.some((w) => w.y === row.y && w.x <= row.x && w.x + w.width >= row.x + row.width))
  }
})
