import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, win32 } from 'node:path'
import { CuError, type ErrorCode } from '../../core/errors.ts'
import type {
  ActionOptions,
  ActionRequest,
  ActionResult,
  Capabilities,
  Capture,
  Delivery,
  DesktopDriver,
  Place,
  Point,
  Rect,
  Tree,
  TreeNode,
  WindowInfo,
} from '../../core/ports.ts'
import type { TargetConfig } from '../../schemas/config.ts'
import type { ReadScreenLock } from '../windows-session.ts'
import { decodePng, encodePng, padBorder, type Pixels, trimShadow } from '../png.ts'

/** 원천: 드라이버 매핑. agent-desktop 1.4.1, 응답 형식 2.7 */
export const DRIVER_VERSION = '1.4.1'
const MAX_OUTPUT = 32 * 1024 * 1024
const KILL_GRACE_MS = 2_000
/** 이보다 적게 남았으면 다시 보내지 않는다. 도중에 끊기면 결과를 알 수 없다 */
const MIN_SCROLL_MS = 1_000
/** 포커스를 옮긴 뒤 텍스트를 보내는 데 남겨 둘 시간 */
const MIN_TYPE_MS = 1_000

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown) => (typeof value === 'string' ? value : '')

export type CallResult =
  | { kind: 'not_started' }
  | { kind: 'no_answer' }
  | { kind: 'answer'; ok: boolean; data: unknown; code: string; delivery: string }

const DELIVERY: Record<string, Delivery> = {
  not_delivered: 'not_sent',
  delivered_verified: 'verified',
  delivered_unverified: 'unverified',
}

const DRAG_MARGIN_MS = 1500

const CODES: Record<string, ErrorCode> = {
  STALE_REF: 'STALE_OBSERVATION',
  SNAPSHOT_NOT_FOUND: 'STALE_OBSERVATION',
  ELEMENT_NOT_FOUND: 'STALE_OBSERVATION',
  APP_NOT_FOUND: 'STALE_OBSERVATION',
  WINDOW_NOT_FOUND: 'STALE_OBSERVATION',
  AMBIGUOUS_TARGET: 'AMBIGUOUS_TARGET',
  // Windows의 관리자 권한 앱, macOS의 화면 기록과 손쉬운 사용 권한 없음
  PERM_DENIED: 'ACCESS_DENIED',
  POLICY_DENIED: 'PHYSICAL_INPUT_REQUIRED',
  TEXT_DROPPED: 'TEXT_MISMATCH',
  ACTION_NOT_SUPPORTED: 'NOT_SUPPORTED',
  PLATFORM_NOT_SUPPORTED: 'NOT_SUPPORTED',
  // 대상이 맨 앞에 없을 때 단축키가 받는 응답
  ACTION_FAILED: 'TARGET_NOT_READY',
  TREE_TOO_LARGE: 'OBSERVATION_INCOMPLETE',
}

/**
 * 패키지 안의 고정 버전만 쓴다. PATH의 프로그램은 찾지 않는다.
 * bin/agent-desktop은 설치 스크립트가 Node.js 실행기에서 네이티브 파일로 바꾸므로 부르지 않는다(1.4.1).
 */
export function bundledDriver(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const manifest = createRequire(import.meta.url).resolve('agent-desktop/package.json')
  const extension = platform === 'win32' ? '.exe' : ''
  return join(dirname(manifest), 'bin', `agent-desktop-${platform}-${arch}${extension}`)
}

export interface DriverOptions {
  /** 실행 파일의 절대 경로 */
  command: string
  /** 항상 앞에 붙일 인수. 시험에서만 쓴다 */
  prefix?: string[]
  /** 드라이버 상태를 둘 곳. 기본값(~/.agent-desktop)을 쓰지 않는다 */
  home: string
  targets: TargetConfig[]
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  capturePath(): string
  /** 캡처 파일의 크기를 읽는다 */
  imageSize(path: string): Promise<{ widthPx: number; heightPx: number }>
  /** 눌린 마우스 버튼을 뗀다. 드라이버에 없는 기능이라 OS별로 넣는다. 떼지 못하면 false */
  releaseMouse?(deadlineMs: number): Promise<boolean>
  /** X11에서 WM_CLASS가 맞는 창의 프로세스. 드라이버는 실행 파일 이름만 준다(드라이버 매핑 G16) */
  pidsOfClass?(wmClass: string, deadlineMs: number): Promise<Set<number>>
  /** 다른 창이 이 지점을 덮고 있는지. macOS에만 있다 */
  covered?(windowId: string, at: Point, deadlineMs: number): Promise<boolean>
  /** Windows의 화면 잠금. 드라이버는 알려 주지 않고 잠긴 동안에도 클릭을 보낸다(드라이버 매핑 G11) */
  screenLock?: ReadScreenLock
}

export class AgentDesktopDriver implements DesktopDriver {
  readonly #o: DriverOptions
  /** 최근 구조 조회의 요소. 전체 구조에서 같은 요소를 찾을 때 쓴다 */
  #seen = new Map<string, Json>()

  constructor(options: DriverOptions) {
    this.#o = options
  }

  /** 쉘을 거치지 않는다. 입력 텍스트는 인수가 아니라 stdin으로 보낸다. */
  call(args: string[], options: { deadlineMs: number; signal?: AbortSignal; stdin?: string }): Promise<CallResult> {
    return new Promise((resolve) => {
      const child = spawn(this.#o.command, [...(this.#o.prefix ?? []), ...args], {
        shell: false,
        windowsHide: true,
        env: { ...this.#o.env, AGENT_DESKTOP_HOME: this.#o.home },
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      const chunks: Buffer[] = []
      let size = 0
      let started = false
      let stopped = false
      let grace: NodeJS.Timeout | undefined
      const finish = (result: CallResult) => {
        clearTimeout(timer)
        clearTimeout(grace)
        options.signal?.removeEventListener('abort', stop)
        resolve(result)
      }
      const stop = () => {
        if (stopped) return
        stopped = true
        child.kill()
        // 자식이 끝나지 않아도 기다림은 끝낸다. 결과는 모르는 것으로 처리된다
        grace = setTimeout(() => {
          child.kill('SIGKILL')
          finish({ kind: 'no_answer' })
        }, KILL_GRACE_MS)
      }
      const timer = setTimeout(stop, options.deadlineMs)
      options.signal?.addEventListener('abort', stop, { once: true })
      if (options.signal?.aborted) stop()
      child.on('spawn', () => (started = true))
      child.on('error', () => finish({ kind: started ? 'no_answer' : 'not_started' }))
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_OUTPUT) stop()
        else chunks.push(chunk)
      })
      child.on('close', () => finish(stopped ? { kind: 'no_answer' } : parse(Buffer.concat(chunks).toString('utf8'))))
      // 자식이 먼저 끝나면 쓰기가 실패할 수 있다. 결과는 close에서 정해진다
      child.stdin.on('error', () => {})
      child.stdin.end(options.stdin ?? '')
    })
  }

  /** 확인하지 못하면 잠긴 것과 같이 다룬다. 이전에 읽은 값은 쓰지 않는다 */
  async #lock(deadlineMs: number): Promise<'locked' | 'unlocked' | 'unknown'> {
    if (this.#o.platform !== 'win32') return 'unlocked'
    return (await this.#o.screenLock?.(deadlineMs)) ?? 'unknown'
  }

  async #query(args: string[], options: { deadlineMs: number; signal?: AbortSignal }): Promise<unknown> {
    if ((await this.#lock(options.deadlineMs)) !== 'unlocked') throw new CuError('SESSION_UNAVAILABLE')
    const result = await this.call(args, options)
    if (result.kind !== 'answer') throw new CuError('DRIVER_FAILED')
    if (!result.ok) throw new CuError(CODES[result.code] ?? 'DRIVER_FAILED')
    return result.data
  }

  /** 남은 시간에 맞춰야 하는 명령은 인수를 함수로 준다 */
  async #action(
    args: string[] | ((leftMs: number) => string[]),
    options: ActionOptions,
    stdin?: string,
  ): Promise<ActionResult> {
    const from = performance.now()
    if ((await this.#lock(options.deadlineMs)) !== 'unlocked') return locked(from)
    const deadlineMs = Math.max(0, options.deadlineMs - Math.round(performance.now() - from))
    const command = typeof args === 'function' ? args(deadlineMs) : args
    const result = await this.call([...(options.physicalInput ? ['--headed'] : []), ...command], {
      deadlineMs,
      ...(stdin !== undefined ? { stdin } : {}),
    }).catch((): CallResult => ({ kind: 'no_answer' }))
    const elapsedMs = Math.round(performance.now() - from)
    if (result.kind === 'not_started') return { delivery: 'not_sent', errorCode: 'DRIVER_FAILED', elapsedMs }
    if (result.kind === 'no_answer') return { delivery: 'uncertain', elapsedMs }
    // 모르는 값은 보냈을 수도 있는 것으로 본다
    const delivery = DELIVERY[result.delivery] ?? 'uncertain'
    if (result.ok) return { delivery, elapsedMs }
    return { delivery, errorCode: CODES[result.code] ?? 'DRIVER_FAILED', elapsedMs }
  }

  async capabilities(options: { deadlineMs: number; signal?: AbortSignal }): Promise<Capabilities> {
    const common = {
      actions: {
        click: 'yes',
        double_click: 'physical',
        right_click: 'yes',
        type: 'yes',
        key: 'yes',
        scroll: 'yes',
        drag: 'physical',
        focus_window: 'physical',
      },
      canReleaseHeldInput: this.#o.releaseMouse !== undefined,
      canDetectUserInput: false,
    } as const
    // 드라이버는 Wayland도 지원한다고 답하지만 이 제품은 지원하지 않는다(DEC-002)
    const { platform, env } = this.#o
    if (platform === 'linux' && (env.XDG_SESSION_TYPE === 'wayland' || (env.WAYLAND_DISPLAY && !env.DISPLAY))) {
      return { ...common, sessionReady: false, problem: 'wayland' }
    }
    if (platform === 'linux' && !env.DISPLAY) return { ...common, sessionReady: false, problem: 'no_desktop' }
    const lock = await this.#lock(options.deadlineMs)
    if (lock !== 'unlocked') {
      return { ...common, sessionReady: false, problem: lock === 'locked' ? 'locked' : 'lock_unknown' }
    }
    const data = await this.#query(['status'], options)
    // macOS는 잠긴 화면을 session.state로 알린다. 다른 OS의 잠금은 이 응답으로 알 수 없다
    const session = isObject(data) && isObject(data.session) ? data.session : {}
    if (session.state === 'screen_locked') return { ...common, sessionReady: false, problem: 'locked' }
    if (session.state === 'no_console_session') return { ...common, sessionReady: false, problem: 'no_desktop' }
    const permissions = isObject(data) && isObject(data.permissions) ? data.permissions : {}
    const state = (name: string) => (isObject(permissions[name]) ? str(permissions[name].state) : '')
    const ok = state('accessibility') === 'granted' && ['granted', 'not_required'].includes(state('screen_recording'))
    return ok ? { ...common, sessionReady: true } : { ...common, sessionReady: false, problem: 'permission' }
  }

  async listWindows(targetId: string, options: { deadlineMs: number; signal?: AbortSignal }): Promise<WindowInfo[]> {
    const data = await this.#query(['list-windows', '--timeout-ms', String(options.deadlineMs)], options)
    if (!Array.isArray(data)) throw new CuError('DRIVER_FAILED')
    const owns = await this.#matcher(targetId, options)
    return data.filter(isObject).flatMap((w) => {
      const bounds = this.#rect(w.bounds)
      if (!owns(w) || w.visible === false || !bounds || !str(w.id) || typeof w.pid !== 'number') return []
      return [
        {
          id: str(w.id),
          pid: w.pid,
          title: str(w.title),
          bounds,
          active: w.is_focused === true,
          minimized: w.minimized === true,
        },
      ]
    })
  }

  /** 창 목록에는 실행 파일 경로가 없어 이름만 비교한다(드라이버 매핑 G6) */
  async #matcher(
    targetId: string,
    options: { deadlineMs: number; signal?: AbortSignal },
  ): Promise<(w: Json) => boolean> {
    const app = this.#target(targetId)
    if (this.#o.platform === 'linux') {
      const pids = await this.#o.pidsOfClass?.(app, options.deadlineMs).catch(() => undefined)
      if (!pids) throw new CuError('DRIVER_FAILED')
      return (w) => typeof w.pid === 'number' && pids.has(w.pid)
    }
    if (this.#o.platform === 'win32') {
      const name = win32.basename(app)
      return (w) => str(w.app_name).toLowerCase() === name.toLowerCase()
    }
    const data = await this.#query(['list-apps'], options)
    const apps = isObject(data) ? Object.values(data).find(Array.isArray) : data
    const pids = (Array.isArray(apps) ? apps : []).filter(isObject).filter((a) => a.bundle_id === app)
    return (w) => pids.some((a) => a.pid === w.pid)
  }

  #target(targetId: string): string {
    const app = this.#o.targets.find((t) => t.id === targetId)?.app
    const { platform } = this.#o
    const name =
      platform === 'win32' ? app?.windows?.path : platform === 'darwin' ? app?.macos?.bundleId : app?.x11?.wmClass
    if (!name) throw new CuError('POLICY_DENIED')
    return name
  }

  async getTree(
    windowId: string,
    options: { deadlineMs: number; signal?: AbortSignal; rootRef?: string },
  ): Promise<Tree> {
    const scope = options.rootRef ? ['--root', options.rootRef] : ['--window-id', windowId]
    const wait = ['--timeout-ms', String(Math.max(500, options.deadlineMs - 1000))]
    const read = (...only: string[]) =>
      this.#query(['snapshot', ...scope, ...only, '--include-bounds', '--max-depth', '50', ...wait], options)
    // 글자까지 읽지 못할 만큼 큰 화면이면 조작할 수 있는 요소만 읽는다
    const all = await read().catch((error: unknown) => {
      if (error instanceof CuError && error.code === 'OBSERVATION_INCOMPLETE') return undefined
      throw error
    })
    const data = isObject(all) && all.complete === true ? all : await read('-i')
    if (!isObject(data) || !isObject(data.tree)) throw new CuError('DRIVER_FAILED')
    if (this.#o.platform === 'linux') markUndrawn(data.tree)
    const nodes: TreeNode[] = []
    this.#seen.clear()
    this.#collect(data.tree, nodes)
    const known = new Set(nodes.flatMap((n) => [n.name, n.value]))
    const texts = [...new Set(textsIn(data.tree))].filter((text) => !known.has(text))
    return { windowId, complete: data.complete === true, nodes, texts }
  }

  #collect(node: Json, out: TreeNode[]): void {
    const states = Array.isArray(node.states) ? node.states.map(str) : []
    const role = str(node.role)
    const bounds = this.#rect(node.bounds)
    if (str(node.ref_id)) {
      this.#seen.set(str(node.ref_id), node)
      out.push({
        ref: str(node.ref_id),
        role,
        name: str(node.name),
        enabled: !states.includes('disabled'),
        visible: !states.includes('offscreen') && !states.includes('hidden'),
        ...(str(node.native_id) ? { nativeId: str(node.native_id) } : {}),
        ...(typeof node.value === 'string' ? { value: node.value } : {}),
        ...(bounds ? { bounds } : {}),
        ...(/secure|password/i.test([role, ...states].join(' ')) ? { secure: true } : {}),
      })
    }
    for (const child of Array.isArray(node.children) ? node.children : [])
      if (isObject(child)) this.#collect(child, out)
  }

  #rect(value: unknown): Rect | undefined {
    if (!isObject(value)) return undefined
    const { x, y, width, height } = value
    if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return undefined
    return {
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
      unit: this.#o.platform === 'darwin' ? 'point' : 'pixel',
    }
  }

  async capture(windowId: string, options: { deadlineMs: number; signal?: AbortSignal }): Promise<Capture> {
    const path = this.#o.capturePath()
    const data = await this.#query(['list-windows'], options)
    const window = (Array.isArray(data) ? data : []).filter(isObject).find((w) => w.id === windowId)
    const windowBounds = this.#rect(window?.bounds)
    if (!windowBounds) throw new CuError('STALE_OBSERVATION')
    await this.#query(['screenshot', '--window-id', windowId, path], options)
    if (this.#o.platform === 'darwin') await fitToWindow(path, windowBounds, trimShadow)
    if (this.#o.platform === 'win32') await fitToWindow(path, windowBounds, padBorder)
    return { windowId, path, ...(await this.#o.imageSize(path)), windowBounds }
  }

  async openApp(targetId: string, options: ActionOptions): Promise<ActionResult> {
    let app: string
    try {
      app = this.#target(targetId)
    } catch {
      return { delivery: 'not_sent', errorCode: 'POLICY_DENIED', elapsedMs: 0 }
    }
    const activate = options.physicalInput ? ['--activate'] : []
    return this.#action(['launch', '--app', app, ...activate, '--timeout', String(options.deadlineMs - 1000)], options)
  }

  act(windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult> {
    const refuse = (errorCode: ErrorCode) => Promise.resolve({ delivery: 'not_sent' as const, errorCode, elapsedMs: 0 })
    switch (request.kind) {
      case 'click':
        if ('ref' in request.at) return this.#action(['click', request.at.ref], options)
        return this.#action(['mouse-click', '--window-id', windowId, '--window-xy', xy(request.at)], options)
      case 'right_click':
        if ('ref' in request.at) return this.#action(['right-click', request.at.ref], options)
        return this.#action(
          ['mouse-click', '--button', 'right', '--window-id', windowId, '--window-xy', xy(request.at)],
          options,
        )
      case 'double_click':
        if (!options.physicalInput) return refuse('PHYSICAL_INPUT_REQUIRED')
        return 'ref' in request.at ? this.#action(['double-click', request.at.ref], options) : refuse('NOT_SUPPORTED')
      case 'type':
        // 이 버전의 type은 대상 참조가 필수다
        return request.ref ? this.#type(windowId, request.ref, request.text, options) : refuse('NOT_SUPPORTED')
      case 'key':
        return this.#action(['press', this.#combo(request.keys), '--window-id', windowId], options)
      case 'scroll':
        if (!request.ref) return refuse('NOT_SUPPORTED')
        return this.#scroll(windowId, request.ref, request.direction, request.amount, options)
      case 'drag':
        if (!options.physicalInput) return refuse('PHYSICAL_INPUT_REQUIRED')
        if (!('ref' in request.from) || !('ref' in request.to)) return refuse('NOT_SUPPORTED')
        return this.#drag(request.from.ref, request.to.ref, options)
      case 'focus_window':
        if (!options.physicalInput) return refuse('PHYSICAL_INPUT_REQUIRED')
        return this.#focus(windowId, options)
      default:
        return request satisfies never
    }
  }

  /** 입력을 보내지 않고 창만 올리므로 실제 마우스를 허용하지 않은 실행에서도 쓴다 */
  async raise(windowId: string, options: { deadlineMs: number }): Promise<void> {
    const { delivery, errorCode } = await this.#focus(windowId, { ...options, requestId: 'raise', physicalInput: true })
    if (errorCode || delivery === 'not_sent') throw new CuError('TARGET_NOT_READY')
  }

  async covered(windowId: string, at: Point, options: { deadlineMs: number }): Promise<boolean> {
    return (await this.#o.covered?.(windowId, at, options.deadlineMs)) ?? false
  }

  async #focus(windowId: string, options: ActionOptions): Promise<ActionResult> {
    const r = await this.#action(['focus-window', '--window-id', windowId], options)
    // 창이 앞에 와도 입력을 보낸 것은 아니어서 성공 응답에 not_delivered가 온다(1.4.1, macOS)
    return r.delivery === 'not_sent' && !r.errorCode ? { ...r, delivery: 'unverified' } : r
  }

  /**
   * Windows의 화면 제어 입력은 입력란에 키보드 포커스가 없으면 거부된다(드라이버 매핑 G20).
   * 창과 입력란을 차례로 활성화하고 텍스트는 한 번만 보낸다. 하나라도 실패하면 텍스트를 보내지 않는다.
   */
  async #type(windowId: string, ref: string, text: string, options: ActionOptions): Promise<ActionResult> {
    const from = performance.now()
    const elapsed = () => Math.round(performance.now() - from)
    const left = () => options.deadlineMs - elapsed()
    if (this.#o.platform === 'win32' && options.physicalInput) {
      if ((await this.#lock(left())) !== 'unlocked') return locked(from)
      for (const step of [
        ['focus-window', '--window-id', windowId],
        ['focus', ref],
      ]) {
        const result = await this.call(['--headed', ...step], { deadlineMs: Math.max(0, left() - MIN_TYPE_MS) })
        if (result.kind === 'answer' && result.ok) continue
        const errorCode = (result.kind === 'answer' && CODES[result.code]) || 'TARGET_NOT_READY'
        return { delivery: 'not_sent', errorCode, elapsedMs: elapsed() }
      }
    }
    const sent = await this.#action(['type', ref, '--stdin'], { ...options, deadlineMs: left() }, text)
    return { ...sent, elapsedMs: elapsed() }
  }

  /**
   * macOS와 X11의 목록은 스크롤을 거부한다. macOS는 감싼 스크롤 영역이 -i 조회에 나오지 않는다(드라이버 매핑 G15).
   * 보내지 않은 것이 확실할 때만 전체 구조에서 상위 영역을 찾아 그쪽으로 보낸다.
   */
  async #scroll(
    windowId: string,
    ref: string,
    direction: string,
    amount: number,
    options: ActionOptions,
  ): Promise<ActionResult> {
    const from = performance.now()
    const left = () => Math.round(options.deadlineMs - (performance.now() - from))
    const send = (to: string, deadlineMs: number) =>
      this.#action(['scroll', to, '--direction', direction, '--amount', String(amount)], { ...options, deadlineMs })
    const first = await send(ref, options.deadlineMs)
    const refused = first.delivery === 'not_sent' && /^(NOT_SUPPORTED|AMBIGUOUS_TARGET)$/.test(first.errorCode ?? '')
    if (this.#o.platform === 'win32' || !refused) return first
    const area = await this.#scrollArea(windowId, ref, left()).catch(() => undefined)
    if (!area || left() < MIN_SCROLL_MS) return first
    return { ...(await send(area, left())), elapsedMs: Math.round(performance.now() - from) }
  }

  /**
   * 요소를 감싼 가장 가까운 스크롤 영역. 없으면 스크롤할 수 있다고 알리는 상위 요소다(드라이버 매핑 G23).
   * 같은 요소가 여럿이고 영역이 하나로 정해지지 않으면 찾지 않은 것으로 한다
   */
  async #scrollArea(windowId: string, ref: string, deadlineMs: number): Promise<string | undefined> {
    const target = this.#seen.get(ref)
    if (!target) return undefined
    const key = (n: Json) => JSON.stringify([n.role, n.name, n.native_id, this.#rect(n.bounds)])
    const args = ['snapshot', '--window-id', windowId, '--include-bounds', '--max-depth', '50']
    const data = await this.#query(args, { deadlineMs })
    const found: (string | undefined)[] = []
    const visit = (node: Json, area?: string, table?: string) => {
      if (key(node) === key(target)) found.push(area ?? table)
      const own = str(node.ref_id) || undefined
      const inside = node.role === 'scrollarea' ? own : area
      const children = childrenOf(node)
      const lists = children.filter(canScroll)
      // 스크롤 막대는 옆에 있는 목록을 움직인다
      const beside = lists.length === 1 ? str(lists[0]?.ref_id) || undefined : undefined
      const outer = canScroll(node) ? own : table
      for (const child of children) visit(child, inside, child.role === 'scrollbar' ? (beside ?? outer) : outer)
    }
    if (isObject(data) && isObject(data.tree)) visit(data.tree)
    return new Set(found).size === 1 ? found[0] : undefined
  }

  #combo(keys: string): string {
    const primary = this.#o.platform === 'darwin' ? 'cmd' : 'ctrl'
    const names: Record<string, string> = { primary, enter: 'return' }
    return keys
      .split('+')
      .map((key) => names[key] ?? key)
      .join('+')
  }

  /** 드라이버의 기본 제한 5초는 느린 PC에서 모자란다. 버튼을 누른 채 강제 종료되지 않게 드라이버가 먼저 끝나게 한다 */
  #drag(from: string, to: string, options: ActionOptions): Promise<ActionResult> {
    return this.#action((leftMs) => {
      const budget = Math.max(500, Math.floor((leftMs - DRAG_MARGIN_MS) / 500) * 500)
      return ['drag', '--from', from, '--to', to, '--timeout-ms', String(budget)]
    }, options)
  }

  async releaseAll(options: { deadlineMs: number }): Promise<'released' | 'unsupported'> {
    if (!this.#o.releaseMouse) return 'unsupported'
    if (!(await this.#o.releaseMouse(options.deadlineMs))) throw new CuError('DRIVER_FAILED')
    return 'released'
  }
}

const childrenOf = (node: Json): Json[] => (Array.isArray(node.children) ? node.children.filter(isObject) : [])

const canScroll = (node: Json) => Array.isArray(node.available_actions) && node.available_actions.includes('Scroll')

/**
 * X11의 일부 목록은 화면 밖의 행을 숨김 표시 없이 위치만 빼고 준다(드라이버 매핑 G24).
 * 역할이 같은 형제에는 위치가 있을 때만 화면 밖으로 본다. 위치를 아예 알리지 않는 앱이 있기 때문이다
 */
function markUndrawn(node: Json, outside = false): void {
  const children = childrenOf(node)
  const drawn = new Set(children.filter((c) => isObject(c.bounds)).map((c) => c.role))
  for (const child of children) {
    const hidden = !isObject(child.bounds) && (outside || drawn.has(child.role))
    if (hidden) child.states = [...(Array.isArray(child.states) ? child.states : []), 'offscreen']
    markUndrawn(child, hidden)
  }
}

/** 버튼 안의 글자처럼 이름 있는 요소에 든 것과 아이콘 글꼴은 뺀다 */
function textsIn(node: Json): string[] {
  const states = Array.isArray(node.states) ? node.states.map(str) : []
  const role = str(node.role)
  if (/secure|password/i.test([role, ...states].join(' '))) return []
  if (str(node.ref_id) && str(node.name)) return []
  const hidden = states.includes('offscreen') || states.includes('hidden')
  const empty = isObject(node.bounds) && node.bounds.height === 0
  const text = (str(node.name) || str(node.value)).replace(/[\p{Co}\s]+/gu, ' ').trim()
  const own = !str(node.ref_id) && role === 'statictext' && !hidden && !empty && text ? [text] : []
  const children = Array.isArray(node.children) ? node.children.filter(isObject) : []
  return [...own, ...children.flatMap(textsIn)]
}

const locked = (from: number): ActionResult => ({
  delivery: 'not_sent',
  errorCode: 'SESSION_UNAVAILABLE',
  elapsedMs: Math.round(performance.now() - from),
})

/** 이미지와 창의 범위가 다르면 이미지에서 고른 자리와 실제로 누르는 자리가 어긋난다 */
async function fitToWindow(
  path: string,
  window: Rect,
  fit: (image: Pixels, window: Rect) => Pixels | undefined,
): Promise<void> {
  const image = decodePng(await readFile(path))
  const fitted = fit(image, window)
  if (!fitted) throw new CuError('CAPTURE_FAILED', '캡처에서 창의 범위를 찾지 못했습니다')
  if (fitted !== image) await writeFile(path, encodePng(fitted))
}

const xy = (place: Place) => ('windowPoint' in place ? `${place.windowPoint.x},${place.windowPoint.y}` : '')

/** 종료 코드가 아니라 JSON으로 판단한다 */
function parse(stdout: string): CallResult {
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    return { kind: 'no_answer' }
  }
  if (!isObject(body) || typeof body.ok !== 'boolean') return { kind: 'no_answer' }
  const data = isObject(body.data) ? body.data : {}
  const error = isObject(body.error) ? body.error : {}
  const disposition = [error.disposition, data.disposition, body.disposition].find(isObject)
  return {
    kind: 'answer',
    ok: body.ok,
    data: body.data,
    code: str(error.code),
    delivery: str(disposition?.delivery) || str(data.delivery),
  }
}
