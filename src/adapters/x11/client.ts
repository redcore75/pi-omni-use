import { readFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import type { Point } from '../../core/ports.ts'

const BUTTON_1 = 0x100
/** 미리 정해진 atom 번호 */
const WM_CLASS = 67
const MAX_PROPERTY_WORDS = 4096
const COOKIE = 'MIT-MAGIC-COOKIE-1'
const padded = (length: number) => Math.ceil(length / 4) * 4

export interface X11 {
  root: number
  /** 새로 만드는 자원의 번호 */
  newId(): number
  /** 답이 없는 요청. 한 번에 하나만 보낸다. 거부돼도 알 수 없다 */
  send(request: Buffer): void
  /** 답이 있는 요청 */
  ask(request: Buffer): Promise<Buffer>
}

/** 드라이버가 주지 않는 정보와 동작만 X 서버에 직접 요청한다. xdotool 같은 프로그램은 기본 설치가 아니다 */
async function withX11<T>(env: NodeJS.ProcessEnv, deadlineMs: number, work: (x: X11) => Promise<T>): Promise<T> {
  const x = await openX11(env, deadlineMs)
  const timer = setTimeout(() => x.close(), deadlineMs)
  try {
    return await work(x)
  } finally {
    clearTimeout(timer)
    x.close()
  }
}

/** 연결해 둔다. 닫거나 Pi가 어떻게 끝나든 X 서버가 이 연결로 만든 창과 요청을 모두 지운다 */
export async function openX11(
  env: NodeJS.ProcessEnv,
  deadlineMs: number,
): Promise<X11 & { close(): void; readonly closed: boolean; unref(): void }> {
  // 이 PC의 화면만 다룬다
  const display = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(env.DISPLAY ?? '')?.[1]
  if (!display) throw new Error('이 PC의 X11 화면이 아님')
  const socket = connect(`/tmp/.X11-unix/X${display}`)
  const timer = setTimeout(() => socket.destroy(new Error('시간 초과')), deadlineMs)
  try {
    const read = reader(socket)
    const cookie = findCookie(await readFile(authorityPath(env)).catch(() => Buffer.alloc(0)), display, hostname())
    socket.write(setupRequest(cookie))
    const head = await read(8)
    const setup = await read(head.readUInt16LE(6) * 4)
    if (head[0] !== 1) throw new Error('X 서버가 연결을 거부함')
    const root = setup.readUInt32LE(32 + padded(setup.readUInt16LE(16)) + 8 * setup[21]!)
    const base = setup.readUInt32LE(4)
    let made = 0
    // 답은 보낸 순서로 오므로 한 번에 하나씩 묻는다
    let queue: Promise<unknown> = Promise.resolve()
    let sent = 0
    const write = (request: Buffer) => {
      sent = (sent + 1) & 0xffff
      socket.write(request)
      return sent
    }
    const ask = async (request: Buffer): Promise<Buffer> => {
      const number = write(request)
      for (;;) {
        const packet = await read(32)
        // 답이 없는 요청이 거부된 것은 건너뛴다
        if (packet[0] === 0 && packet.readUInt16LE(2) === number) throw new Error('X 요청 거부')
        // 요청하지 않아도 오는 이벤트는 건너뛴다
        if (packet[0] === 1) return Buffer.concat([packet, await read(packet.readUInt32LE(4) * 4)])
      }
    }
    return {
      root,
      newId: () => base + ++made,
      send: (request) => void write(request),
      ask: (request) => {
        const answer = queue.then(() => ask(request))
        queue = answer.catch(() => {})
        return answer
      },
      close: () => void socket.destroy(),
      get closed() {
        return socket.destroyed
      },
      unref: () => void socket.unref(),
    }
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

const authorityPath = (env: NodeJS.ProcessEnv) => env.XAUTHORITY || join(env.HOME || homedir(), '.Xauthority')

/** 왼쪽 버튼이 눌려 있을 때만 그 자리에서 뗀다. 누르거나 옮기지 않는다. 끝난 뒤 떼어져 있으면 true */
export function releaseMouseX11(env: NodeJS.ProcessEnv, deadlineMs: number): Promise<boolean> {
  return withX11(env, deadlineMs, async (x) => {
    const pointer = windowRequest(38, x.root)
    const held = async () => ((await x.ask(pointer)).readUInt16LE(24) & BUTTON_1) !== 0
    if (!(await held())) return true
    const xtest = await x.ask(named(98, 'XTEST'))
    if (xtest[8] !== 1) return false
    const up = Buffer.alloc(36)
    // FakeInput, 길이 9, ButtonRelease, 왼쪽 버튼
    up.set([xtest[9]!, 2, 9, 0, 5, 1])
    x.send(up)
    return !(await held())
  }).catch(() => false)
}

/** 화면 기준 마우스 위치 */
export function pointerX11(env: NodeJS.ProcessEnv, deadlineMs: number): Promise<Point> {
  return withX11(env, deadlineMs, async (x) => {
    const reply = await x.ask(windowRequest(38, x.root))
    return { x: reply.readInt16LE(16), y: reply.readInt16LE(18) }
  })
}

/** 대상 창 번호 하나만 넘기는 요청 */
export function windowRequest(opcode: number, window: number): Buffer {
  const out = Buffer.from([opcode, 0, 2, 0, 0, 0, 0, 0])
  out.writeUInt32LE(window, 4)
  return out
}

/** WM_CLASS의 두 이름 중 하나가 같은 창을 가진 프로세스. 창 관리자가 아는 창만 본다 */
export function pidsOfClass(env: NodeJS.ProcessEnv, wmClass: string, deadlineMs: number): Promise<Set<number>> {
  return withX11(env, deadlineMs, async (x) => {
    const [list, pid] = [await atom(x, '_NET_CLIENT_LIST'), await atom(x, '_NET_WM_PID')]
    const windows = await property(x, x.root, list)
    const pids = new Set<number>()
    for (let at = 0; at + 4 <= windows.length; at += 4) {
      const window = windows.readUInt32LE(at)
      const names = (await property(x, window, WM_CLASS)).toString().toLowerCase().split('\0')
      const owner = await property(x, window, pid)
      if (names.includes(wmClass.toLowerCase()) && owner.length === 4) pids.add(owner.readUInt32LE())
    }
    return pids
  })
}

const atom = async (x: X11, name: string) => (await x.ask(named(16, name, 1))).readUInt32LE(8)

async function property(x: X11, window: number, name: number): Promise<Buffer> {
  const request = Buffer.alloc(24)
  request.set([20, 0, 6, 0])
  request.writeUInt32LE(window, 4)
  request.writeUInt32LE(name, 8)
  request.writeUInt32LE(MAX_PROPERTY_WORDS, 20)
  // 목록을 받은 뒤 닫힌 창은 거부된다
  const reply = await x.ask(request).catch(() => undefined)
  return reply?.subarray(32, 32 + (reply.readUInt32LE(16) * reply[1]!) / 8) ?? Buffer.alloc(0)
}

/** 화면의 이 지점을 눌렀을 때 입력을 받을 창의 프로세스. 프로세스를 적지 않은 창이 덮고 있으면 undefined */
export function pidAtX11(env: NodeJS.ProcessEnv, at: Point, deadlineMs: number): Promise<number | undefined> {
  return withX11(env, deadlineMs, async (x) => {
    const pid = await atom(x, '_NET_WM_PID')
    const request = Buffer.alloc(16)
    request.set([40, 0, 4, 0])
    request.writeUInt32LE(x.root, 4)
    request.writeInt16LE(at.x, 12)
    request.writeInt16LE(at.y, 14)
    let found: number | undefined
    // 창 관리자의 테두리 안에 앱의 창이 들어 있으므로 안쪽으로 따라간다
    for (let window = x.root; window !== 0; window = (await x.ask(request)).readUInt32LE(8)) {
      const owner = window === x.root ? Buffer.alloc(0) : await property(x, window, pid)
      if (owner.length === 4) found = owner.readUInt32LE()
      request.writeUInt32LE(window, 8)
    }
    return found
  })
}

/** 이름을 보내는 요청(QueryExtension, InternAtom) */
export function named(opcode: number, name: string, flag = 0): Buffer {
  const out = Buffer.alloc(8 + padded(name.length))
  out.set([opcode, flag])
  out.writeUInt16LE(out.length / 4, 2)
  out.writeUInt16LE(name.length, 4)
  out.write(name, 8)
  return out
}

function setupRequest(cookie: Buffer | undefined): Buffer {
  const name = Buffer.from(cookie ? COOKIE : '')
  const data = cookie ?? Buffer.alloc(0)
  const out = Buffer.alloc(12 + padded(name.length) + padded(data.length))
  out.write('l')
  out.writeUInt16LE(11, 2)
  out.writeUInt16LE(name.length, 6)
  out.writeUInt16LE(data.length, 8)
  name.copy(out, 12)
  data.copy(out, 12 + padded(name.length))
  return out
}

/** 인증 파일에서 이 화면의 값을 고른다. 이 PC의 항목, 모든 주소의 항목 순서다 */
export function findCookie(file: Buffer, display: string, host: string): Buffer | undefined {
  let at = 0
  let any: Buffer | undefined
  const field = () => {
    const size = file.readUInt16BE(at)
    at += 2 + size
    if (at > file.length) throw new RangeError('잘린 파일')
    return file.subarray(at - size, at)
  }
  try {
    while (at < file.length) {
      const family = file.readUInt16BE(at)
      at += 2
      const [address, number, name, data] = [field().toString(), field().toString(), field().toString(), field()]
      if (name !== COOKIE || (number !== '' && number !== display)) continue
      if (family === 256 && address === host) return data
      if (family === 65535) any ??= data
    }
  } catch {
    // 쓰는 중이거나 잘린 파일이면 읽은 데까지만 쓴다
  }
  return any
}

/** 정한 길이만큼 모일 때까지 기다린다. 연결이 끊기면 실패한다 */
function reader(socket: Socket): (size: number) => Promise<Buffer> {
  let buffered = Buffer.alloc(0)
  let failure: Error | undefined
  let wake = () => {}
  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk])
    wake()
  })
  socket.on('error', (error) => {
    failure = error
    wake()
  })
  socket.on('close', () => {
    failure ??= new Error('연결 끊김')
    wake()
  })
  return async (size) => {
    while (buffered.length < size) {
      if (failure) throw failure
      await new Promise<void>((resolve) => (wake = resolve))
    }
    const out = buffered.subarray(0, size)
    buffered = buffered.subarray(size)
    return out
  }
}
