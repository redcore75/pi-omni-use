import { spawn } from 'node:child_process'
import type { CommandResult, SystemRunner } from '../core/ports.ts'
import { redact } from '../core/redact.ts'

const DEFAULT_SECONDS = 60
const KILL_GRACE_MS = 2_000
const MAX_BYTES = 64 * 1024
const MAX_OUTPUT = 2_000

/** Pi에 준 API 키가 등록한 프로그램으로 넘어가지 않게 필요한 것만 전달한다 */
const PASSED =
  /^(path|pathext|home|user|logname|lang|lc_\w+|tz|tmpdir|temp|tmp|systemroot|windir|comspec|userprofile|appdata|localappdata|programfiles|programfiles\(x86\)|programdata|display|xauthority|xdg_\w+|dbus_session_bus_address)$/i

/** 등록한 실행 파일을 적힌 인수 그대로 실행한다. 쉘을 거치지 않으므로 인수가 명령으로 해석되지 않는다 */
export const systemRunner = (env: NodeJS.ProcessEnv): SystemRunner => ({
  run: ({ command, args = [], timeoutSeconds = DEFAULT_SECONDS }) =>
    new Promise<CommandResult>((resolve) => {
      const child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.fromEntries(Object.entries(env).filter(([name]) => PASSED.test(name))),
      })
      let started = false
      let tail = Buffer.alloc(0)
      let killer: NodeJS.Timeout | undefined
      const keep = (chunk: Buffer) => (tail = Buffer.concat([tail, chunk]).subarray(-MAX_BYTES))
      child.stdout.on('data', keep)
      child.stderr.on('data', keep)
      const finish = (exitCode: number | null) => {
        clearTimeout(timer)
        clearTimeout(killer)
        resolve({ started, exitCode, output: readable(tail) })
      }
      const timer = setTimeout(() => {
        child.kill()
        // 끝나지 않거나 자식이 출력을 잡고 있어도 기다림은 끝낸다
        killer = setTimeout(() => {
          child.kill('SIGKILL')
          finish(null)
        }, KILL_GRACE_MS)
      }, timeoutSeconds * 1000)
      child.on('spawn', () => (started = true))
      child.on('error', () => finish(null))
      child.on('close', (code) => finish(code))
    }),
})

function readable(bytes: Buffer): string {
  const text = redact(bytes.toString('utf8'))
    .replace(/\u001b\[[\d;]*[A-Za-z]/g, '')
    .trim()
  return text.length > MAX_OUTPUT ? `…${text.slice(1 - MAX_OUTPUT)}` : text
}
