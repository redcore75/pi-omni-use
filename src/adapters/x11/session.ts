import { execFile } from 'node:child_process'
import type { KeepAwake } from '../power.ts'
import type { ReadScreenLock } from '../windows/session.ts'
import { named, openX11 } from './client.ts'

const START_MS = 5_000

/** logind가 적어 둔 잠금 상태. 잠금을 적지 않는 데스크톱에서는 잠겨도 unlocked다 */
export function loginLock(env: NodeJS.ProcessEnv, command = '/usr/bin/loginctl'): ReadScreenLock {
  const session = /^\w+$/.test(env.XDG_SESSION_ID ?? '') ? env.XDG_SESSION_ID! : 'auto'
  const args = ['show-session', session, '--property=LockedHint', '--value']
  return (deadlineMs) =>
    new Promise((resolve) => {
      execFile(command, args, { timeout: deadlineMs }, (error, stdout) => {
        const hint = error ? '' : stdout.trim()
        resolve(hint === 'yes' ? 'locked' : hint === 'no' ? 'unlocked' : 'unknown')
      })
    })
}

/** 연결해 있는 동안 화면 보호기와 화면 꺼짐을 미룬다. Pi가 어떻게 끝나든 X 서버가 되돌린다 */
export async function suspendScreenSaver(env: NodeJS.ProcessEnv): Promise<{ close(): void }> {
  const x = await openX11(env, START_MS)
  try {
    const found = await x.ask(named(98, 'MIT-SCREEN-SAVER'))
    if (found[8] !== 1) throw new Error('화면 보호기 확장이 없음')
    const major = found[9]!
    // QueryVersion 1.1, 그다음 SuspendScreenSaver
    await x.ask(Buffer.from([major, 0, 2, 0, 1, 1, 0, 0]))
    x.send(Buffer.from([major, 5, 2, 0, 1, 0, 0, 0]))
    // 거부되면 여기서 드러난다
    await x.ask(Buffer.from([major, 0, 2, 0, 1, 1, 0, 0]))
    x.unref()
    return x
  } catch (error) {
    x.close()
    throw error
  }
}

/** 절전은 logind가, 화면 꺼짐은 X 서버가 막는다. 하나라도 안 되면 막지 못한 것으로 본다 */
export function keepAwakeX11(inhibit: KeepAwake, screen: () => Promise<{ close(): void }>): KeepAwake {
  return async () => {
    const sleep = await inhibit()
    if (!sleep.held) return sleep
    try {
      const saver = await screen()
      return {
        held: true,
        hold: {
          release: async () => {
            saver.close()
            await sleep.hold.release()
          },
        },
      }
    } catch {
      await sleep.hold.release()
      return { held: false, reason: '화면이 꺼지는 것을 막지 못했습니다.' }
    }
  }
}
