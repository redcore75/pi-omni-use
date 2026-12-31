import { crc32, deflateSync, inflateSync } from 'node:zlib'

export interface Pixels {
  width: number
  height: number
  /** RGB는 3, RGBA는 4 */
  channels: 3 | 4
  /** 위에서 아래로, 왼쪽에서 오른쪽으로 이어진 값 */
  data: Buffer
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 8비트 RGB와 RGBA PNG만 읽는다 */
export function decodePng(bytes: Buffer): Pixels {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error('PNG가 아닙니다')
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : undefined
  if (bytes[24] !== 8 || !channels || bytes[28] !== 0) throw new Error('지원하지 않는 PNG 형식입니다')
  const parts: Buffer[] = []
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at)
    if (bytes.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + length))
    at += length + 12
  }
  const packed = inflateSync(Buffer.concat(parts))
  const stride = width * channels
  const data = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = packed[y * (stride + 1)]
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? (data[y * stride + i - channels] ?? 0) : 0
      const up = y > 0 ? (data[(y - 1) * stride + i] ?? 0) : 0
      const corner = y > 0 && i >= channels ? (data[(y - 1) * stride + i - channels] ?? 0) : 0
      const add =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? (left + up) >> 1
              : filter === 4
                ? paeth(left, up, corner)
                : 0
      data[y * stride + i] = (packed[y * (stride + 1) + 1 + i] ?? 0) + add
    }
  }
  return { width, height, channels, data }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

export function encodePng({ width, height, channels, data }: Pixels): Buffer {
  const chunk = (type: string, content: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), content])
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    size.writeUInt32BE(content.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8)
  const stride = width * channels
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) data.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * macOS의 창 캡처에는 창 둘레의 반투명 그림자가 들어 있고, 크기는 창이 활성인지에 따라 다르다.
 * 가운데 줄과 칸에서 불투명한 범위를 찾아 창만 남긴다. 창 크기와 맞지 않으면 좌표를 믿을 수 없어 undefined다.
 */
export function trimShadow(image: Pixels, window: { width: number; height: number }): Pixels | undefined {
  const { width, height, channels, data } = image
  const fits = (w: number, h: number) => Math.abs(w / window.width - h / window.height) * window.width <= 2
  if (channels === 3) return fits(width, height) ? image : undefined
  const opaque = (x: number, y: number) => data[(y * width + x) * 4 + 3] === 255
  const span = (size: number, hit: (i: number) => boolean) => {
    let [from, to] = [0, size]
    while (from < to && !hit(from)) from++
    while (to > from && !hit(to - 1)) to--
    return [from, to - from] as const
  }
  const [x, w] = span(width, (i) => opaque(i, height >> 1))
  const [y, h] = span(height, (i) => opaque(width >> 1, i))
  // 창보다 작으면 창 안의 투명한 부분을 그림자로 잘못 본 것이다
  if (w < window.width - 2 || h < window.height - 2 || !fits(w, h)) return undefined
  if (w === width && h === height) return image
  const out = Buffer.alloc(w * h * 4)
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * width + x) * 4
    data.copy(out, row * w * 4, from, from + w * 4)
  }
  return { width: w, height: h, channels, data: out }
}
