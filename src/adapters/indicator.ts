import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ControlIndicator, Point } from '../core/ports.ts'

const START_MS = 15_000
const STOP_MS = 5000
/** 화살표가 도착해 눈에 띌 때까지. 보조 스크립트의 이동 시간(300ms)보다 길어야 한다 */
const POINT_MS = 450

export function startHelper(command: string, args: string[]): ChildProcess {
  const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin.on('error', () => {})
  child.on('error', () => {})
  return child
}

export const hasEnded = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

/** 정상으로 끝났으면 true */
export async function finished(child: ChildProcess): Promise<boolean> {
  if (!hasEnded(child)) {
    await Promise.race([once(child, 'exit').catch(() => {}), sleep(STOP_MS, undefined, { ref: false })])
  }
  return child.exitCode === 0
}

/** 표시를 맡은 보조 프로세스. 표준 입력에 창 번호나 "x y"를 한 줄씩 보내고, 입력이 닫히면 스스로 끝난다 */
export class IndicatorProcess {
  protected readonly child: ChildProcess

  constructor(child: ChildProcess) {
    this.child = child
  }

  get ended(): boolean {
    return hasEnded(this.child)
  }

  /** 준비됐다고 답하면 true */
  protected async ready(): Promise<boolean> {
    const { child } = this
    const no = () => false
    const ready = await Promise.race([
      once(child.stdout!, 'data').then(([data]) => String(data).startsWith('ready'), no),
      once(child, 'exit').then(no, no),
      sleep(START_MS, false, { ref: false }),
    ])
    if (ready) {
      // 이 프로세스 때문에 Pi가 끝나지 못하면 안 된다. Pi가 끝나면 입력이 닫혀 스스로 되돌리고 끝난다
      child.unref()
      for (const pipe of [child.stdin, child.stdout]) (pipe as unknown as Socket).unref()
    }
    return ready
  }

  /** 테두리를 다른 창으로 옮긴다 */
  follow(window: string): void {
    this.child.stdin?.write(`${window}\n`)
  }

  /** 화살표를 화면 좌표로 옮긴다 */
  async point({ x, y }: Point): Promise<void> {
    this.child.stdin?.write(`${x} ${y}\n`)
    await sleep(POINT_MS)
  }

  /** 표시를 지운다. 커서를 되돌리지 못했으면 false */
  async stop(): Promise<boolean> {
    this.child.ref()
    this.child.stdin?.end()
    if (!(await finished(this.child))) this.child.kill()
    return true
  }
}

/** 실행하는 동안 조작하는 창을 표시한다. 표시하지 못해도 실행은 계속하고 한 번 알린다 */
export class WindowIndicator implements ControlIndicator {
  #current: Promise<IndicatorProcess | undefined> | undefined
  #stopped: Promise<unknown> = Promise.resolve()
  #warned = false
  readonly #start: (window: string) => Promise<IndicatorProcess | undefined>
  readonly #warn: (message: string) => void

  constructor(start: (window: string) => Promise<IndicatorProcess | undefined>, warn: (message: string) => void) {
    this.#start = start
    this.#warn = warn
  }

  async show(windowId: string): Promise<void> {
    // 드라이버의 창 ID는 w- 뒤에 OS의 창 번호가 붙는다
    const window = /^w-(\d+)$/.exec(windowId)?.[1]
    if (!window) return
    // 앞의 표시가 커서를 되돌린 뒤에 켜야 새 커서가 지워지지 않는다
    const current = (this.#current ??= this.#stopped.then(() => this.#start(window)))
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
