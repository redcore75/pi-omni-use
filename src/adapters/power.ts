import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { PowerGuard } from '../core/ports.ts'

export type KeepAwake = PowerGuard['keepAwake']

const START_MS = 10_000
const STOP_MS = 2_000

const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

/** 보조 프로세스가 떠 있는 동안만 막는다. 스크립트와 인수는 고정이다(DEC-215) */
export function keepAwakeWith(command: string, args: string[], startMs = START_MS): KeepAwake {
  return async () => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    child.stdin.on('error', () => {})
    const failed = () => 'failed'
    const answer = await Promise.race([
      once(child.stdout, 'data').then(([data]) => String(data).trim(), failed),
      // 띄우지 못하면 error가 먼저 와서 once가 거절된다
      once(child, 'exit').then(failed, failed),
      sleep(startMs, 'timeout', { ref: false }),
    ])
    if (answer !== 'ready') {
      child.kill()
      const reason = answer === 'timeout' ? '보조 프로그램이 답하지 않았습니다.' : 'Windows가 요청을 받지 않았습니다.'
      return { held: false, reason }
    }
    // 이 프로세스 때문에 Pi가 끝나지 못하면 안 된다. Pi가 끝나면 함께 끝나고 절전 방지도 풀린다
    child.unref()
    for (const pipe of [child.stdin, child.stdout]) (pipe as unknown as Socket).unref()
    return {
      held: true,
      hold: {
        release: async () => {
          if (ended(child)) return
          child.ref()
          child.stdin.end()
          await Promise.race([once(child, 'exit'), sleep(STOP_MS, undefined, { ref: false })])
          if (!ended(child)) child.kill()
        },
      },
    }
  }
}

/** 지원하지 않는 OS에서는 undefined. macOS와 X11은 아직 만들지 않았다 */
export function osKeepAwake(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): KeepAwake | undefined {
  if (platform !== 'win32') return undefined
  return keepAwakeWith(join(env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), [
    ...['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'],
    fileURLToPath(new URL('./windows-awake.ps1', import.meta.url)),
  ])
}
