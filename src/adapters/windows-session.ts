import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export type ScreenLock = 'locked' | 'unlocked' | 'unknown'
export type ReadScreenLock = (deadlineMs: number) => Promise<ScreenLock>

/** 처음에는 PowerShell을 띄우느라 1초쯤 걸린다 */
const MAX_WAIT_MS = 4_000

/**
 * 보조 프로세스 하나를 띄워 두고 물을 때마다 새로 읽는다. 이전 답을 다시 쓰지 않는다.
 * 답이 늦거나 프로세스가 끝나면 unknown이고, 다음에 물을 때 새로 띄운다.
 */
export function screenLockReader(command: string, args: string[]): ReadScreenLock {
  let helper: ChildProcessWithoutNullStreams | undefined
  let nextId = 0
  const waiting = new Map<string, (answer: ScreenLock) => void>()

  const drop = (child: ChildProcessWithoutNullStreams) => {
    child.kill()
    if (helper !== child) return
    helper = undefined
    for (const answer of [...waiting.values()]) answer('unknown')
  }
  const start = (): ChildProcessWithoutNullStreams => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: 'pipe' })
    child.on('error', () => drop(child))
    child.on('exit', () => drop(child))
    child.stdin.on('error', () => drop(child))
    child.stderr.resume()
    createInterface({ input: child.stdout }).on('line', (line) => {
      const [id = '', state] = line.trim().split(' ')
      waiting.get(id)?.(state === 'locked' || state === 'unlocked' ? state : 'unknown')
    })
    // 이 프로세스 때문에 Pi가 끝나지 못하면 안 된다. Pi가 끝나면 입력이 닫혀 스스로 끝난다
    child.unref()
    for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as unknown as Socket).unref()
    return child
  }

  return (deadlineMs) =>
    new Promise((resolve) => {
      const child = (helper ??= start())
      const id = String(++nextId)
      const timer = setTimeout(() => drop(child), Math.max(0, Math.min(deadlineMs, MAX_WAIT_MS)))
      waiting.set(id, (answer) => {
        clearTimeout(timer)
        waiting.delete(id)
        resolve(answer)
      })
      child.stdin.write(`${id}\n`)
    })
}

let shared: ReadScreenLock | undefined

/** 드라이버를 여러 번 만들어도 보조 프로세스는 하나만 쓴다. 스크립트와 인수는 고정이다(DEC-215) */
export function windowsScreenLock(env: NodeJS.ProcessEnv): ReadScreenLock {
  return (shared ??= screenLockReader(
    join(env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      ...['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'],
      fileURLToPath(new URL('./windows-session.ps1', import.meta.url)),
    ],
  ))
}
