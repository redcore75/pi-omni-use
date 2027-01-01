import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { PowerGuard } from '../core/ports.ts'
import { hasEnded } from './helper-process.ts'
import { keepAwakeX11, suspendScreenSaver } from './x11/session.ts'

export type KeepAwake = PowerGuard['keepAwake']

const START_MS = 10_000
const STOP_MS = 2_000

/** 보조 프로세스가 떠 있는 동안만 막는다. 스크립트와 인수는 고정이다(DEC-215) */
export function keepAwakeWith(
  command: string,
  args: string[],
  startMs = START_MS,
  refused = 'Windows가 요청을 받지 않았습니다.',
): KeepAwake {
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
      const reason = answer === 'timeout' ? '보조 프로그램이 답하지 않았습니다.' : refused
      return { held: false, reason }
    }
    // 이 프로세스 때문에 Pi가 끝나지 못하면 안 된다. Pi가 끝나면 함께 끝나고 절전 방지도 풀린다
    child.unref()
    for (const pipe of [child.stdin, child.stdout]) (pipe as unknown as Socket).unref()
    return {
      held: true,
      hold: {
        release: async () => {
          if (hasEnded(child)) return
          child.ref()
          child.stdin.end()
          await Promise.race([once(child, 'exit'), sleep(STOP_MS, undefined, { ref: false })])
          if (!hasEnded(child)) child.kill()
        },
      },
    }
  }
}

/** pmset -g assertions의 출력에서 이 프로세스가 절전과 화면 꺼짐을 모두 막고 있는지 본다 */
export function holdsAssertions(text: string, pid: number): boolean {
  const own = text.split('\n').filter((line) => line.includes(`pid ${pid}(`))
  return ['PreventUserIdleSystemSleep', 'PreventUserIdleDisplaySleep'].every((kind) =>
    own.some((l) => l.includes(kind)),
  )
}

function readAssertions(): Promise<string> {
  return new Promise((resolve) => {
    execFile('/usr/bin/pmset', ['-g', 'assertions'], { timeout: STOP_MS }, (error, stdout) =>
      resolve(error ? '' : stdout),
    )
  })
}

/** 막는 프로그램은 준비됐다고 알려 주지 않으므로 OS에 물어 확인한다 */
export function caffeinateWith(
  command: string,
  args: string[],
  assertions: () => Promise<string>,
  startMs = START_MS,
): KeepAwake {
  return async () => {
    const child: ChildProcess = spawn(command, args, { shell: false, stdio: 'ignore' })
    let broken = false
    child.once('error', () => (broken = true))
    const until = Date.now() + startMs
    while (!broken && !hasEnded(child) && Date.now() < until) {
      if (child.pid !== undefined && holdsAssertions(await assertions(), child.pid)) {
        child.unref()
        return { held: true, hold: { release: async () => void child.kill() } }
      }
      await sleep(100)
    }
    child.kill()
    return { held: false, reason: 'macOS에서 절전 방지가 켜진 것을 확인하지 못했습니다.' }
  }
}

/** 막은 뒤에만 안의 명령이 실행된다. 표준 입력이 닫히면 끝나므로 Pi가 어떻게 끝나든 함께 풀린다 */
const INHIBIT = [
  ...['--what=idle:sleep', '--who=pi-omni-use', '--why=Computer Use', '--mode=block'],
  ...['/bin/sh', '-c', 'echo ready; exec cat >/dev/null'],
]

/** 지원하지 않는 OS에서는 undefined */
export function osKeepAwake(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): KeepAwake | undefined {
  if (platform === 'darwin') {
    // -d 화면 꺼짐, -i 절전. -w는 Pi가 어떻게 끝나든 함께 끝나게 한다
    return caffeinateWith('/usr/bin/caffeinate', ['-d', '-i', '-w', String(process.pid)], readAssertions)
  }
  if (platform === 'linux') {
    const refused = 'systemd가 절전 방지를 받지 않았습니다.'
    return keepAwakeX11(keepAwakeWith('/usr/bin/systemd-inhibit', INHIBIT, START_MS, refused), () =>
      suspendScreenSaver(env),
    )
  }
  if (platform !== 'win32') return undefined
  return keepAwakeWith(join(env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'), [
    ...['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'],
    fileURLToPath(new URL('./windows/awake.ps1', import.meta.url)),
  ])
}
