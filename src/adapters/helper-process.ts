import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const STOP_MS = 5000

/** 이 프로그램이 띄우는 보조 프로세스. 표준 입력이 닫히면 스스로 끝나게 만든다 */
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
