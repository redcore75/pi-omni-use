import { setTimeout as sleep } from 'node:timers/promises'
import type { Point } from '../../core/ports.ts'
import { type Mark, POINT_MS } from '../indicator.ts'
import { named, openX11, windowRequest } from './client.ts'

const START_MS = 5_000
const EDGE = 6
const ARROW = 48
const GLIDE_MS = 300
/** X11에는 캡처에서 빼는 기능이 없어 다음 관측에 찍히지 않게 지운다 */
const ARROW_MS = 2_000
const FAST_MS = 16
const IDLE_MS = 50
const SETTLE_MS = 300
const RED = 0xff0000
const WHITE = 0xffffff
const VIEWABLE = 2
/** 화살표 끝이 왼쪽 위인 32 x 32 그림 */
const SHAPE = [
  [1, 1],
  [1, 24],
  [6.5, 19],
  [10.5, 28],
  [14.5, 26],
  [10.5, 17.5],
  [18, 17.5],
] as const

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** 창을 가리지 않게 바깥에 두고, 화면을 벗어나는 쪽만 안에 그린다. 위, 아래, 왼쪽, 오른쪽 순서다 */
export function frameSides(window: Box, screen: { width: number; height: number }): Box[] {
  const x = Math.max(window.x - EDGE, 0)
  const y = Math.max(window.y - EDGE, 0)
  const width = Math.max(EDGE, Math.min(window.x + window.width + EDGE, screen.width) - x)
  const height = Math.max(EDGE, Math.min(window.y + window.height + EDGE, screen.height) - y)
  return [
    { x, y, width, height: EDGE },
    { x, y: y + height - EDGE, width, height: EDGE },
    { x, y, width: EDGE, height },
    { x: x + width - EDGE, y, width: EDGE, height },
  ]
}

/** 화살표 모양을 가로줄로 나눈다. grow만큼 넓히면 흰 테두리가 된다 */
export function arrowRows(grow: number): Box[] {
  const points = SHAPE.map(([x, y]) => [(x * ARROW) / 32, (y * ARROW) / 32] as const)
  const inside = (x: number, y: number) =>
    points.reduce((hit, [ax, ay], i) => {
      const [bx, by] = points[(i + 1) % points.length]!
      return ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax ? !hit : hit
    }, false)
  const near = [-grow, 0, grow]
  const rows: Box[] = []
  for (let y = 0; y < ARROW; y++) {
    const filled = Array.from({ length: ARROW }, (_, x) =>
      near.some((dx) => near.some((dy) => inside(x + 0.5 + dx, y + 0.5 + dy))),
    )
    for (let x = 0; x < ARROW; x++) {
      if (!filled[x] || filled[x - 1]) continue
      const end = filled.indexOf(false, x)
      rows.push({ x, y, width: (end === -1 ? ARROW : end) - x, height: 1 })
    }
  }
  return rows
}

type Connection = Awaited<ReturnType<typeof openX11>>

/**
 * 제어 중임을 알리는 빨간 테두리와 조작할 자리를 가리키는 빨간 화살표.
 * 창 관리자가 다루지 않는 창으로 만들고 대상 창 바로 위에 둔다. 클릭은 그대로 통과한다.
 * 보조 프로그램이 필요 없고, Pi가 어떻게 끝나든 연결이 끊기면 X 서버가 지운다.
 */
export class X11Indicator implements Mark {
  readonly #x: Connection
  readonly #screen: { width: number; height: number }
  readonly #frame: number[]
  readonly #arrow: number[]
  #target: number
  /** 창 관리자가 대상 창을 감싼 창. 쌓는 순서는 이 창을 기준으로 정한다 */
  #top: number | undefined
  #shown = ''
  #movedAt = 0
  #pointed: Point | undefined
  #glide: { from: Point; to: Point; since: number } | undefined
  #pointing = false
  #timer: NodeJS.Timeout | undefined

  private constructor(x: Connection, screen: { width: number; height: number }, shape: number, target: number) {
    this.#x = x
    this.#screen = screen
    this.#target = target
    this.#frame = Array.from({ length: 4 }, () => this.#create(shape, RED))
    // 흰 창 위에 조금 작은 빨간 창을 올려 테두리로 보이게 한다
    this.#arrow = [this.#create(shape, WHITE, arrowRows(2)), this.#create(shape, RED, arrowRows(0))]
  }

  /** 표시하지 못하면 undefined */
  static async start(env: NodeJS.ProcessEnv, window: string): Promise<X11Indicator | undefined> {
    const x = await openX11(env, START_MS).catch(() => undefined)
    if (!x) return undefined
    try {
      const shape = await x.ask(named(98, 'SHAPE'))
      if (shape[8] !== 1) throw new Error('SHAPE 확장이 없음')
      const mark = new X11Indicator(x, await geometry(x, x.root), shape[9]!, Number(window))
      await mark.#follow(Date.now())
      if (!mark.#shown) throw new Error('창이 보이지 않음')
      x.unref()
      mark.#schedule()
      return mark
    } catch {
      x.close()
      return undefined
    }
  }

  get ended(): boolean {
    return this.#x.closed
  }

  follow(window: string): void {
    if (Number(window) === this.#target) return
    this.#target = Number(window)
    this.#top = undefined
  }

  async point(at: Point): Promise<void> {
    if (!this.#shown) return
    const from = this.#pointed ?? (await pointer(this.#x).catch(() => at))
    this.#glide = { from, to: at, since: Date.now() }
    this.#pointed = at
    await sleep(POINT_MS)
  }

  async stop(): Promise<void> {
    clearTimeout(this.#timer)
    this.#x.close()
  }

  #schedule(): void {
    if (this.ended) return
    const busy = this.#glide || Date.now() - this.#movedAt < SETTLE_MS
    this.#timer = setTimeout(
      () =>
        void this.#tick()
          .catch(() => this.#hide())
          .finally(() => this.#schedule()),
      busy ? FAST_MS : IDLE_MS,
    ).unref()
  }

  async #tick(): Promise<void> {
    const now = Date.now()
    await this.#follow(now)
    const { from, to, since } = this.#glide ?? {}
    if (!from || !to || since === undefined) return
    const t = Math.min(1, (now - since) / GLIDE_MS)
    const k = t * (2 - t)
    if (now - since > ARROW_MS) {
      this.#glide = undefined
      this.#pointing = false
      for (const id of this.#arrow) this.#x.send(windowRequest(UNMAP, id))
      return
    }
    // 가리키는 자리를 덮지 않게 조금 떨어뜨린다
    const at = { x: from.x + (to.x - from.x) * k + 2, y: from.y + (to.y - from.y) * k + 2 }
    for (const id of this.#arrow) this.#place(id, { ...at, width: ARROW, height: ARROW })
    if (this.#pointing) return
    this.#pointing = true
    for (const id of this.#arrow) this.#x.send(windowRequest(MAP, id))
  }

  async #follow(now: number): Promise<void> {
    const x = this.#x
    try {
      this.#top ??= await topLevel(x, this.#target)
      // 창이 닫혔으면 거부되고, 최소화됐으면 보이지 않는다
      const state = (await x.ask(windowRequest(GET_ATTRIBUTES, this.#top)))[26]
      if (state !== VIEWABLE) return this.#hide()
      const box = await geometry(x, this.#top)
      const key = JSON.stringify(box)
      if (key !== this.#shown) {
        // 가리키던 자리가 창과 함께 옮겨졌다
        if (this.#shown) this.#clearArrow()
        for (const [i, side] of frameSides(box, this.#screen).entries()) this.#place(this.#frame[i]!, side)
        if (!this.#shown) for (const id of this.#frame) x.send(windowRequest(MAP, id))
        this.#shown = key
        this.#movedAt = now
      }
      await this.#stack(this.#top)
    } catch (error) {
      if (this.ended) throw error
      this.#top = undefined
      this.#hide()
    }
  }

  /** 대상 바로 위에 두어 대상을 덮는 창이 표시도 덮게 한다. 이미 맞으면 건드리지 않는다 */
  async #stack(top: number): Promise<void> {
    const own = [...this.#frame, ...this.#arrow]
    const order = await children(this.#x, this.#x.root)
    const at = order.indexOf(top)
    if (at === -1) {
      this.#top = undefined
      return
    }
    if (own.every((id, i) => order[at + 1 + i] === id)) return
    let below = top
    for (const id of own) {
      const request = Buffer.alloc(20)
      request.set([CONFIGURE, 0, 5, 0])
      request.writeUInt32LE(id, 4)
      // 형제 창과 쌓는 방식(Above)
      request.writeUInt16LE(0x60, 8)
      request.writeUInt32LE(below, 12)
      this.#x.send(request)
      below = id
    }
  }

  #clearArrow(): void {
    this.#glide = this.#pointed = undefined
    if (this.#pointing) for (const id of this.#arrow) this.#x.send(windowRequest(UNMAP, id))
    this.#pointing = false
  }

  #hide(): void {
    if (this.ended || !this.#shown) return
    this.#shown = ''
    this.#clearArrow()
    for (const id of this.#frame) this.#x.send(windowRequest(UNMAP, id))
  }

  #place(id: number, { x, y, width, height }: Box): void {
    const request = Buffer.alloc(28)
    request.set([CONFIGURE, 0, 7, 0])
    request.writeUInt32LE(id, 4)
    request.writeUInt16LE(0x0f, 8)
    request.writeInt32LE(Math.round(x), 12)
    request.writeInt32LE(Math.round(y), 16)
    request.writeUInt32LE(Math.round(width), 20)
    request.writeUInt32LE(Math.round(height), 24)
    this.#x.send(request)
  }

  #create(shape: number, color: number, rows?: Box[]): number {
    const id = this.#x.newId()
    const request = Buffer.alloc(40)
    // CreateWindow, 깊이와 비주얼은 부모와 같게
    request.set([1, 0, 10, 0])
    request.writeUInt32LE(id, 4)
    request.writeUInt32LE(this.#x.root, 8)
    request.writeUInt16LE(ARROW, 16)
    request.writeUInt16LE(ARROW, 18)
    request.writeUInt16LE(1, 22)
    // 배경색, 창 관리자가 다루지 않음
    request.writeUInt32LE(0x202, 28)
    request.writeUInt32LE(color, 32)
    request.writeUInt32LE(1, 36)
    this.#x.send(request)
    if (rows) this.#x.send(shapeRequest(shape, id, 0, rows))
    // 입력을 받는 모양을 비우면 클릭이 아래 창으로 간다
    this.#x.send(shapeRequest(shape, id, 2, []))
    return id
  }
}

const GET_ATTRIBUTES = 3
const MAP = 8
const UNMAP = 10
const CONFIGURE = 12
const GET_GEOMETRY = 14
const QUERY_TREE = 15
const QUERY_POINTER = 38

/** ShapeRectangles. kind는 0이 보이는 모양, 2가 입력을 받는 모양이다 */
function shapeRequest(major: number, window: number, kind: 0 | 2, rows: Box[]): Buffer {
  const out = Buffer.alloc(16 + rows.length * 8)
  out.set([major, 1])
  out.writeUInt16LE(out.length / 4, 2)
  out.set([0, kind, 0, 0], 4)
  out.writeUInt32LE(window, 8)
  rows.forEach(({ x, y, width, height }, i) => {
    out.writeInt16LE(x, 16 + i * 8)
    out.writeInt16LE(y, 18 + i * 8)
    out.writeUInt16LE(width, 20 + i * 8)
    out.writeUInt16LE(height, 22 + i * 8)
  })
  return out
}

/** 부모 기준 자리와 테두리를 더한 크기 */
async function geometry(x: Connection, window: number): Promise<Box> {
  const reply = await x.ask(windowRequest(GET_GEOMETRY, window))
  const border = reply.readUInt16LE(20) * 2
  return {
    x: reply.readInt16LE(12),
    y: reply.readInt16LE(14),
    width: reply.readUInt16LE(16) + border,
    height: reply.readUInt16LE(18) + border,
  }
}

async function topLevel(x: Connection, window: number): Promise<number> {
  for (let at = window; ;) {
    const parent = (await x.ask(windowRequest(QUERY_TREE, at))).readUInt32LE(12)
    if (parent === x.root) return at
    if (parent === 0) throw new Error('창이 아님')
    at = parent
  }
}

/** 아래에서 위 순서 */
async function children(x: Connection, window: number): Promise<number[]> {
  const reply = await x.ask(windowRequest(QUERY_TREE, window))
  return Array.from({ length: reply.readUInt16LE(16) }, (_, i) => reply.readUInt32LE(32 + i * 4))
}

async function pointer(x: Connection): Promise<Point> {
  const reply = await x.ask(windowRequest(QUERY_POINTER, x.root))
  return { x: reply.readInt16LE(16), y: reply.readInt16LE(18) }
}
