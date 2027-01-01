import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cropPng, decodePng, encodePng, padBorder, type Pixels, trimShadow } from '../../src/adapters/png.ts'

/** 그림자 여백이 있는 창 캡처. 창 안의 값은 자리마다 다르다 */
function shot(w: number, h: number, [left, top, right, bottom]: number[], inside = 255): Pixels {
  const [width, height] = [w + left! + right!, h + top! + bottom!]
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [cx, cy] = [x - left!, y - top!]
      const hit = cx >= 0 && cy >= 0 && cx < w && cy < h
      // 둥근 모서리는 투명하다
      const corner = (cx < 3 || cx >= w - 3) && (cy < 3 || cy >= h - 3)
      data.set(hit && !corner ? [cx % 256, cy % 256, 7, inside] : [0, 0, 0, 90], (y * width + x) * 4)
    }
  }
  return { width, height, channels: 4, data }
}

test('T04 캡처의 그림자를 잘라 창의 왼쪽 위가 이미지의 왼쪽 위가 된다', () => {
  // 첫 값은 macOS 27에서 잰 활성 창의 여백이다
  for (const [margin, scale] of [
    [[56, 38, 56, 74], 1],
    [[20, 12, 20, 30], 1],
    [[112, 76, 112, 148], 2],
  ] as const) {
    const image = decodePng(encodePng(shot(200 * scale, 120 * scale, [...margin])))
    const out = trimShadow(image, { width: 200, height: 120 })
    assert.deepEqual([out?.width, out?.height], [200 * scale, 120 * scale])
    const at = (50 * out!.width + 40) * 4
    assert.deepEqual([...out!.data.subarray(at, at + 4)], [40, 50, 7, 255])
  }
})

test('T04 그림자가 없으면 그대로 쓰고, 창의 범위를 정하지 못하면 거부한다', () => {
  const window = { width: 200, height: 120 }
  const exact = shot(200, 120, [0, 0, 0, 0])
  assert.equal(trimShadow(exact, window), exact)
  assert.equal(trimShadow(shot(200, 120, [56, 38, 56, 74], 200), window), undefined, '반투명한 창')
  assert.equal(trimShadow(shot(150, 120, [56, 38, 56, 74]), window), undefined, '크기가 다른 창')
  const rgb: Pixels = { width: 312, height: 232, channels: 3, data: Buffer.alloc(312 * 232 * 3) }
  assert.equal(trimShadow(rgb, window), undefined, '투명도가 없는 캡처')
})

test('T04 Windows 캡처에 빠진 테두리를 채워 이미지의 자리가 창 기준 좌표와 같아진다', () => {
  // 첫 값은 Windows 10, 배율 125%에서 잰 크기다. 둘째는 최대화한 창이다
  for (const [width, height, top] of [
    [902, 639, 0],
    [902, 631, 8],
  ] as const) {
    for (const channels of [3, 4] as const) {
      const data = Buffer.alloc(width * height * channels, 255)
      const at = (x: number, y: number, w: number) => (y * w + x) * channels
      data[at(0, 0, width)] = 1
      data[at(width - 1, height - 1, width)] = 2
      const out = padBorder({ width, height, channels, data }, { width: 918, height: 647 })!
      assert.deepEqual([out.width, out.height, out.data.length], [918, 647, 918 * 647 * channels])
      assert.equal(out.data[at(8, top, 918)], 1)
      assert.equal(out.data[at(909, 638, 918)], 2)
      assert.deepEqual([out.data[at(7, top, 918)], out.data[at(8, 639, 918)]], [0, 0])
    }
  }
})

test('T04 Windows에서 테두리가 없으면 그대로 쓰고, 테두리로 설명할 수 없는 크기는 거부한다', () => {
  const image = (width: number, height: number): Pixels => ({
    ...{ width, height, channels: 3 },
    data: Buffer.alloc(width * height * 3),
  })
  const window = { width: 200, height: 120 }
  const exact = image(200, 120)
  assert.equal(padBorder(exact, window), exact)
  for (const [w, h] of [
    [201, 120],
    [199, 120],
    [200, 112],
    [184, 120],
    [184, 100],
    [100, 60],
    [400, 240],
  ] as const) {
    assert.equal(padBorder(image(w, h), window), undefined, `${w}x${h}`)
  }
})

test('일부만 남기고, 이미지 밖은 자르지 않는다', () => {
  const data = Buffer.from(Array.from({ length: 4 * 3 * 3 }, (_, i) => i))
  const source = encodePng({ width: 4, height: 3, channels: 3, data })
  const part = decodePng(cropPng(source, { x: 1, y: 1, width: 2, height: 2 }))
  assert.deepEqual([part.width, part.height], [2, 2])
  assert.deepEqual([...part.data], [15, 16, 17, 18, 19, 20, 27, 28, 29, 30, 31, 32])
  assert.throws(() => cropPng(source, { x: 3, y: 0, width: 2, height: 1 }))
})
