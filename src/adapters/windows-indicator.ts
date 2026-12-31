import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { ControlIndicator, Point } from '../core/ports.ts'

const SCRIPT = fileURLToPath(new URL('./windows-indicator.ps1', import.meta.url))
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')
const START_MS = 15_000
const STOP_MS = 5000
/** 화살표가 도착해 눈에 띌 때까지. windows-indicator.ps1의 GlideMs보다 길어야 한다 */
const POINT_MS = 450

function run(args: string[]): ChildProcess {
  return spawn(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', SCRIPT, ...args], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

/** 정상으로 끝났으면 true */
async function finished(child: ChildProcess): Promise<boolean> {
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([once(child, 'exit').catch(() => {}), sleep(STOP_MS, undefined, { ref: false })])
  }
  return child.exitCode === 0
}

/** 제어 중임을 알리는 빨간 테두리와 빨간 마우스 커서. Windows에서만 쓴다 */
export class Indicator {
  readonly #child: ChildProcess
  readonly #hidden: boolean
  #stopping = false

  private constructor(child: ChildProcess, hidden: boolean) {
    this.#child = child
    this.#hidden = hidden
    // 표시 프로세스만 갑자기 끝나면 빨간 커서가 남는다
    child.once('exit', () => {
      if (!this.#stopping && !hidden) run(['-Restore']).on('error', () => {})
    })
  }

  get ended(): boolean {
    return this.#child.exitCode !== null || this.#child.signalCode !== null
  }

  /** 표시하지 못하면 undefined. 이때도 커서는 원래대로 둔다 */
  static async start(
    first: { pid: number } | { window: string },
    options: { hidden?: boolean } = {},
  ): Promise<Indicator | undefined> {
    const hidden = options.hidden ?? false
    const child = run([
      ...('pid' in first ? ['-Id', String(first.pid)] : ['-Window', first.window]),
      ...(hidden ? ['-Hidden'] : []),
    ])
    child.stdin?.on('error', () => {})
    child.on('error', () => {})
    const indicator = new Indicator(child, hidden)
    const ready = await Promise.race([
      once(child.stdout!, 'data').then(
        ([data]) => String(data).startsWith('ready'),
        () => false,
      ),
      once(child, 'exit').then(
        () => false,
        () => false,
      ),
      sleep(START_MS, false, { ref: false }),
    ])
    if (ready) {
      // 이 프로세스 때문에 Pi가 끝나지 못하면 안 된다. Pi가 끝나면 입력이 닫혀 스스로 되돌리고 끝난다
      child.unref()
      for (const pipe of [child.stdin, child.stdout]) (pipe as unknown as Socket).unref()
      return indicator
    }
    await indicator.stop()
    return undefined
  }

  /** 테두리를 다른 창으로 옮긴다 */
  follow(window: string): void {
    this.#child.stdin?.write(`${window}\n`)
  }

  /** 화살표를 화면 좌표로 옮긴다 */
  async point({ x, y }: Point): Promise<void> {
    this.#child.stdin?.write(`${x} ${y}\n`)
    await sleep(POINT_MS)
  }

  /** 테두리를 지우고 커서를 되돌린다. 되돌리지 못했으면 false */
  async stop(): Promise<boolean> {
    this.#stopping = true
    this.#child.ref()
    this.#child.stdin?.end()
    if (await finished(this.#child)) return true
    this.#child.kill()
    if (this.#hidden) return false
    // 보조 프로세스가 강제로 끝나면 빨간 커서가 남으므로 한 번 더 되돌린다
    const restore = run(['-Restore'])
    restore.on('error', () => {})
    return finished(restore)
  }
}

/** 실행하는 동안 조작하는 창을 표시한다. 표시하지 못해도 실행은 계속하고 한 번 알린다 */
export class WindowsIndicator implements ControlIndicator {
  #current: Promise<Indicator | undefined> | undefined
  #stopped: Promise<unknown> = Promise.resolve()
  #warned = false
  readonly #warn: (message: string) => void

  constructor(warn: (message: string) => void) {
    this.#warn = warn
  }

  async show(windowId: string): Promise<void> {
    // 드라이버의 창 ID는 w- 뒤에 창 핸들이 붙는다
    const window = /^w-(\d+)$/.exec(windowId)?.[1]
    if (!window) return
    // 앞의 표시가 커서를 되돌린 뒤에 켜야 새 커서가 지워지지 않는다
    const current = (this.#current ??= this.#stopped.then(() => Indicator.start({ window })))
    const indicator = await current
    if (indicator && !indicator.ended) return indicator.follow(window)
    if (indicator && this.#current === current) this.#current = undefined
    if (!this.#warned) this.#warn('빨간 테두리와 커서를 표시하지 못했습니다. 실행은 계속합니다.')
    this.#warned = true
  }

  async point(at: Point): Promise<void> {
    const indicator = await this.#current
    if (indicator && !indicator.ended) await indicator.point(at)
  }

  hide(): Promise<void> {
    const current = this.#current
    this.#current = undefined
    const stopped = this.#stopped.then(async () => {
      const indicator = await current
      if (indicator && !(await indicator.stop())) {
        this.#warn('마우스 커서를 되돌리지 못했습니다. 로그아웃했다가 다시 로그인하면 돌아옵니다.')
      }
    })
    this.#stopped = stopped
    return stopped
  }
}
