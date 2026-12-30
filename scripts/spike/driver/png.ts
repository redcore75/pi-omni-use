import { inflateSync } from 'node:zlib'

export interface Pixels {
  width: number
  height: number
  at(x: number, y: number): readonly [number, number, number]
}

/** 8비트 RGB와 RGBA PNG만 읽는다. 시험 창의 표시점을 찾는 데 쓴다 */
export function decodePng(bytes: Buffer): Pixels {
  if (bytes.readUInt32BE(0) !== 0x89504e47) throw new Error('PNG가 아닙니다')
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : 0
  if (bytes[24] !== 8 || channels === 0 || bytes[28] !== 0) throw new Error('지원하지 않는 PNG 형식입니다')
  const parts: Buffer[] = []
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at)
    if (bytes.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + length))
    at += length + 12
  }
  const packed = inflateSync(Buffer.concat(parts))
  const stride = width * channels
  const out = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = packed[y * (stride + 1)]
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? (out[y * stride + i - channels] ?? 0) : 0
      const up = y > 0 ? (out[(y - 1) * stride + i] ?? 0) : 0
      const corner = y > 0 && i >= channels ? (out[(y - 1) * stride + i - channels] ?? 0) : 0
      const add = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter ?? 0] ?? 0
      out[y * stride + i] = (packed[y * (stride + 1) + 1 + i] ?? 0) + add
    }
  }
  return {
    width,
    height,
    at: (x, y) => {
      const i = y * stride + x * channels
      return [out[i] ?? 0, out[i + 1] ?? 0, out[i + 2] ?? 0]
    },
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** 자홍색 표시점 두 개의 중심. 왼쪽 위와 오른쪽 아래 절반에서 하나씩 찾는다 */
export function findMarkers(image: Pixels): [{ x: number; y: number }, { x: number; y: number }] | undefined {
  const sums = [
    { x: 0, y: 0, n: 0 },
    { x: 0, y: 0, n: 0 },
  ]
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const [r, g, b] = image.at(x, y)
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
