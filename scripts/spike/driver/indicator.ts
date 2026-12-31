import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { POWERSHELL } from './window.ts'

const SCRIPT = fileURLToPath(new URL('./indicator.ps1', import.meta.url))
const START_MS = 15_000
const STOP_MS = 5000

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

  private constructor(child: ChildProcess, hidden: boolean) {
    this.#child = child
    this.#hidden = hidden
  }

  /** 표시하지 못하면 undefined. 이때도 커서는 원래대로 둔다 */
  static async start(pid: number, options: { hidden?: boolean } = {}): Promise<Indicator | undefined> {
    const hidden = options.hidden ?? false
    const child = run(['-Id', String(pid), ...(hidden ? ['-Hidden'] : [])])
    child.stdin?.on('error', () => {})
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
    if (ready) return indicator
    await indicator.stop()
    return undefined
  }

  /** 테두리를 지우고 커서를 되돌린다. 되돌리지 못했으면 false */
  async stop(): Promise<boolean> {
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
