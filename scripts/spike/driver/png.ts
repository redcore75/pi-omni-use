import type { Pixels } from '../../../src/adapters/png.ts'

/** 자홍색 표시점 두 개의 중심. 왼쪽 위와 오른쪽 아래 절반에서 하나씩 찾는다 */
export function findMarkers(image: Pixels): [{ x: number; y: number }, { x: number; y: number }] | undefined {
  const sums = [
    { x: 0, y: 0, n: 0 },
    { x: 0, y: 0, n: 0 },
  ]
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * image.channels
      const [r = 0, g = 0, b = 0] = image.data.subarray(i, i + 3)
      if (r < 200 || g > 60 || b < 200) continue
      const sum = sums[x + y < (image.width + image.height) / 2 ? 0 : 1]!
      sum.x += x + 0.5
      sum.y += y + 0.5
      sum.n++
    }
  }
  const [a, b] = sums.map(({ x, y, n }) => (n >= 20 ? { x: x / n, y: y / n } : undefined))
  return a && b ? [a, b] : undefined
}
