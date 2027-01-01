import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHelper } from '../helper-process.ts'
import { IndicatorProcess } from '../indicator.ts'

const SCRIPT = fileURLToPath(new URL('./indicator.ps1', import.meta.url))
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')

const run = (args: string[]) =>
  startHelper(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', SCRIPT, ...args])

/** 제어 중임을 알리는 빨간 테두리와 조작할 자리를 가리키는 빨간 화살표 */
export class Indicator extends IndicatorProcess {
  /** 표시하지 못하면 undefined */
  static async start(
    first: { pid: number } | { window: string },
    options: { hidden?: boolean } = {},
  ): Promise<Indicator | undefined> {
    const args = [
      ...('pid' in first ? ['-Id', String(first.pid)] : ['-Window', first.window]),
      ...(options.hidden ? ['-Hidden'] : []),
    ]
    const indicator = new Indicator(
      startHelper(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', SCRIPT, ...args]),
    )
    if (await indicator.ready()) return indicator
    await indicator.stop()
    return undefined
  }
}
