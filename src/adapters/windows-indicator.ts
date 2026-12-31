import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { finished, IndicatorProcess, startHelper } from './indicator.ts'

const SCRIPT = fileURLToPath(new URL('./windows-indicator.ps1', import.meta.url))
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')

const run = (args: string[]) =>
  startHelper(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', SCRIPT, ...args])

/** 제어 중임을 알리는 빨간 테두리와 빨간 마우스 커서 */
export class Indicator extends IndicatorProcess {
  readonly #hidden: boolean
  #stopping = false

  private constructor(child: ChildProcess, hidden: boolean) {
    super(child)
    this.#hidden = hidden
    // 표시 프로세스만 갑자기 끝나면 빨간 커서가 남는다
    child.once('exit', () => {
      if (!this.#stopping && !hidden) run(['-Restore'])
    })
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
    const indicator = new Indicator(child, hidden)
    if (await indicator.ready()) return indicator
    await indicator.stop()
    return undefined
  }

  override async stop(): Promise<boolean> {
    this.#stopping = true
    this.child.ref()
    this.child.stdin?.end()
    if (await finished(this.child)) return true
    this.child.kill()
    // 보조 프로세스가 강제로 끝나면 빨간 커서가 남으므로 한 번 더 되돌린다
    return this.#hidden ? false : finished(run(['-Restore']))
  }
}
