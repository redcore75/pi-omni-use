import type { DriverOptions } from './drivers/agent-desktop.ts'
import { releaseMouse } from './macos-input.ts'
import { windowsScreenLock } from './windows-session.ts'
import { pidsOfClass, releaseMouseX11 } from './x11.ts'

/** 드라이버에 없어 OS별로 채우는 기능. Windows의 버튼 떼기는 시험 뒤 추가한다(DEC-209) */
export function osExtras(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Pick<DriverOptions, 'releaseMouse' | 'pidsOfClass' | 'screenLock'> {
  if (platform === 'darwin') return { releaseMouse }
  if (platform === 'linux') {
    return {
      releaseMouse: (deadlineMs) => releaseMouseX11(env, deadlineMs),
      pidsOfClass: (wmClass, deadlineMs) => pidsOfClass(env, wmClass, deadlineMs),
    }
  }
  if (platform === 'win32') return { screenLock: windowsScreenLock(env) }
  return {}
}
