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
  Point,
  Rect,
  Tree,
  WindowInfo,
} from '../../core/ports.ts'
import type { DesktopTargetConfig } from '../../schemas/config.ts'
import type { ReadScreenLock } from '../windows/session.ts'
import { isObject, type Json, markUndrawn, nodesIn, rectOf, scrollAreaOf, str, textsIn } from './agent-desktop-tree.ts'
import { decodePng, encodePng, padBorder, type Pixels, trimShadow } from '../png.ts'

/** 원천: 드라이버 매핑. agent-desktop 1.4.1, 응답 형식 2.7 */
export const DRIVER_VERSION = '1.4.1'
const MAX_OUTPUT = 32 * 1024 * 1024
const KILL_GRACE_MS = 2_000
/** 이보다 적게 남았으면 다시 보내지 않는다. 도중에 끊기면 결과를 알 수 없다 */
const MIN_SCROLL_MS = 1_000
const MIN_CLICK_MS = 1_000
/** 포커스를 옮긴 뒤 텍스트를 보내는 데 남겨 둘 시간 */
const MIN_TYPE_MS = 1_000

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
/** 잠금을 묻느라 조작에 쓸 시간을 없애지 않는다 */
const LOCK_MS = 2_000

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
  targets: DesktopTargetConfig[]
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  capturePath(): string
  /** 캡처 파일의 크기를 읽는다 */
  imageSize(path: string): Promise<{ widthPx: number; heightPx: number }>
  /** 눌린 마우스 버튼을 뗀다. 드라이버에 없는 기능이라 OS별로 넣는다. 떼지 못하면 false */
  releaseMouse?(deadlineMs: number): Promise<boolean>
  /** X11에서 WM_CLASS가 맞는 창의 프로세스. 드라이버는 실행 파일 이름만 준다(드라이버 매핑 G16) */
  pidsOfClass?(wmClass: string, deadlineMs: number): Promise<Set<number>>
  /** 화면의 이 지점에서 입력을 받을 창의 프로세스. X11에만 있다 */
  pidAt?(at: Point, deadlineMs: number): Promise<number | undefined>
  /** 다른 창이 이 지점을 덮고 있는지. macOS에만 있다 */
  covered?(windowId: string, at: Point, deadlineMs: number): Promise<boolean>
  /** Windows와 Linux의 화면 잠금. 드라이버는 알려 주지 않는다. Windows에서는 잠긴 동안에도 클릭을 보낸다(드라이버 매핑 G11) */
  screenLock?: ReadScreenLock
  /** 앱이 아니라 프로세스로 창을 고르는 대상. 전용 브라우저에 쓴다. 등록한 앱이면 없다 */
  pidOf?(targetId: string): number | undefined
  /** 마우스의 현재 위치 */
  pointer?(deadlineMs: number): Promise<Point>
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
    if (this.#o.platform === 'win32') return (await this.#o.screenLock?.(deadlineMs)) ?? 'unknown'
    // Linux는 잠금을 알려 주지 않는 데스크톱이 있어 잠겼다고 답할 때만 막는다
    return (await this.#o.screenLock?.(deadlineMs)) === 'locked' ? 'locked' : 'unlocked'
  }

  /** macOS는 조회할 때마다 묻지 않고 보내기 직전에만 드라이버에 묻는다 */
  async #lockedNow(deadlineMs: number): Promise<boolean> {
    if (this.#o.platform !== 'darwin') return (await this.#lock(deadlineMs)) !== 'unlocked'
    const result = await this.call(['status'], { deadlineMs: Math.min(deadlineMs, LOCK_MS) })
    const data = result.kind === 'answer' && isObject(result.data) ? result.data : {}
    return isObject(data.session) && data.session.state === 'screen_locked'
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
    if (await this.#lockedNow(options.deadlineMs)) return locked(from)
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
      canDetectUserInput: this.#o.pointer !== undefined,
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
      const bounds = rectOf(w.bounds, this.#unit)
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
    const pid = this.#o.pidOf?.(targetId)
    if (pid) return (w) => w.pid === pid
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
    const { nodes, seen } = nodesIn(data.tree, this.#unit)
    this.#seen = seen
    const known = new Set(nodes.flatMap((n) => [n.name, n.value]))
    const texts = [...new Set(textsIn(data.tree))].filter((text) => !known.has(text))
    return { windowId, complete: data.complete === true, nodes, texts }
  }

  async capture(windowId: string, options: { deadlineMs: number; signal?: AbortSignal }): Promise<Capture> {
    const path = this.#o.capturePath()
    const data = await this.#query(['list-windows'], options)
    const window = (Array.isArray(data) ? data : []).filter(isObject).find((w) => w.id === windowId)
    const windowBounds = rectOf(window?.bounds, this.#unit)
    if (!windowBounds) throw new CuError('STALE_OBSERVATION')
    await this.#query(['screenshot', '--window-id', windowId, path], options)
    if (this.#o.platform === 'darwin') await fitToWindow(path, windowBounds, trimShadow)
    if (this.#o.platform === 'win32') await fitToWindow(path, windowBounds, padBorder)
    return { windowId, path, ...(await this.#o.imageSize(path)), windowBounds }
  }

  async openApp(targetId: string, options: ActionOptions): Promise<ActionResult> {
    let app: string
    try {
      const name = this.#target(targetId)
      const x11 = this.#o.targets.find((t) => t.id === targetId)?.app.x11
      app = (this.#o.platform === 'linux' && x11?.launch) || name
    } catch {
      return { delivery: 'not_sent', errorCode: 'POLICY_DENIED', elapsedMs: 0 }
    }
    const activate = options.physicalInput ? ['--activate'] : []
    const args = ['launch', '--app', app, ...activate, '--timeout', String(options.deadlineMs - 1000)]
    return doneWithoutInput(await this.#action(args, options))
  }

  act(windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult> {
    const refuse = (errorCode: ErrorCode) => Promise.resolve({ delivery: 'not_sent' as const, errorCode, elapsedMs: 0 })
    switch (request.kind) {
      case 'click':
        if ('ref' in request.at) return this.#action(['click', request.at.ref], options)
        return this.#clickAt(windowId, request.at.windowPoint, [], options)
      case 'right_click':
        if ('ref' in request.at) return this.#action(['right-click', request.at.ref], options)
        return this.#clickAt(windowId, request.at.windowPoint, ['--button', 'right'], options)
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

  /**
   * X11에서는 좌표를 줘도 그 자리에 접근성 요소가 없으면 거부한다(드라이버 매핑 G29).
   * 보내지 않은 것이 확실하고 사용자가 실제 마우스를 허용했으며 그 자리가 대상 앱의 창일 때만 실제 마우스로 한 번 누른다.
   */
  async #clickAt(windowId: string, at: Point, button: string[], options: ActionOptions): Promise<ActionResult> {
    const from = performance.now()
    const left = () => Math.round(options.deadlineMs - (performance.now() - from))
    const first = await this.#action(
      ['mouse-click', ...button, '--window-id', windowId, '--window-xy', xy(at)],
      options,
    )
    const { pidAt } = this.#o
    if (!pidAt || first.delivery !== 'not_sent' || first.errorCode !== 'NOT_SUPPORTED') return first
    const refuse = (errorCode: ErrorCode): ActionResult => {
      return { delivery: 'not_sent', errorCode, elapsedMs: options.deadlineMs - left() }
    }
    if (!options.physicalInput) return refuse('PHYSICAL_INPUT_REQUIRED')
    const data = await this.#query(['list-windows'], { deadlineMs: left() }).catch(() => undefined)
    const window = (Array.isArray(data) ? data : []).filter(isObject).find((w) => w.id === windowId)
    const bounds = rectOf(window?.bounds, this.#unit)
    if (!bounds) return refuse('STALE_OBSERVATION')
    const spot = { x: Math.round(bounds.x + at.x), y: Math.round(bounds.y + at.y) }
    const owner = await pidAt(spot, Math.max(1, left())).catch(() => undefined)
    if (owner === undefined || owner !== window?.pid || left() < MIN_CLICK_MS) return refuse('TARGET_NOT_READY')
    const sent = await this.#action(['mouse-click', ...button, `--xy=${xy(spot)}`], { ...options, deadlineMs: left() })
    return { ...sent, elapsedMs: options.deadlineMs - left() }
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
    return doneWithoutInput(await this.#action(['focus-window', '--window-id', windowId], options))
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

  get #unit(): Rect['unit'] {
    return this.#o.platform === 'darwin' ? 'point' : 'pixel'
  }

  /**
   * 목록이나 행, 스크롤 막대는 스크롤을 거부할 수 있다. Windows 탐색기는 막대가 거부한다(G27). macOS는 감싼 스크롤 영역이 -i 조회에 나오지 않는다(드라이버 매핑 G15).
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
    if (!refused) return first
    const area = await this.#scrollArea(windowId, ref, left()).catch(() => undefined)
    if (!area || left() < MIN_SCROLL_MS) return first
    return { ...(await send(area, left())), elapsedMs: Math.round(performance.now() - from) }
  }

  async #scrollArea(windowId: string, ref: string, deadlineMs: number): Promise<string | undefined> {
    const target = this.#seen.get(ref)
    if (!target) return undefined
    const args = ['snapshot', '--window-id', windowId, '--include-bounds', '--max-depth', '50']
    const data = await this.#query(args, { deadlineMs })
    return isObject(data) && isObject(data.tree) ? scrollAreaOf(data.tree, target) : undefined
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

  async pointer(options: { deadlineMs: number }): Promise<Point> {
    if (!this.#o.pointer) throw new CuError('NOT_SUPPORTED')
    return this.#o.pointer(options.deadlineMs)
  }

  async releaseAll(options: { deadlineMs: number }): Promise<'released' | 'unsupported'> {
    if (!this.#o.releaseMouse) return 'unsupported'
    if (!(await this.#o.releaseMouse(options.deadlineMs))) throw new CuError('DRIVER_FAILED')
    return 'released'
  }
}

/**
 * 창이 앞에 왔거나 앱이 이미 켜져 있으면 입력을 보낸 것이 아니어서 성공 응답에도 not_delivered가 온다(1.4.1, macOS).
 * 그대로 두면 드라이버 고장으로 보고 실행을 멈춘다
 */
const doneWithoutInput = (r: ActionResult): ActionResult =>
  r.delivery === 'not_sent' && !r.errorCode ? { ...r, delivery: 'unverified' } : r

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

const xy = ({ x, y }: Point) => `${x},${y}`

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
