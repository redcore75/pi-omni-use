import type { ControlIndicator } from '../core/ports.ts'
import type { DriverOptions } from './drivers/agent-desktop.ts'
import { WindowIndicator } from './indicator.ts'
import { MacIndicator } from './macos/indicator.ts'
import { releaseMouse } from './macos/input.ts'
import { coveredMac } from './macos/windows.ts'
import { Indicator } from './windows/indicator.ts'
import { windowsScreenLock } from './windows/session.ts'
import { pidsOfClass, releaseMouseX11 } from './x11/client.ts'

/** 드라이버에 없어 OS별로 채우는 기능. Windows의 버튼 떼기는 시험 뒤 추가한다(DEC-209) */
export function osExtras(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Pick<DriverOptions, 'releaseMouse' | 'pidsOfClass' | 'screenLock' | 'covered'> {
  if (platform === 'darwin') return { releaseMouse, covered: coveredMac }
  if (platform === 'linux') {
    return {
      releaseMouse: (deadlineMs) => releaseMouseX11(env, deadlineMs),
      pidsOfClass: (wmClass, deadlineMs) => pidsOfClass(env, wmClass, deadlineMs),
    }
  }
  if (platform === 'win32') return { screenLock: windowsScreenLock(env) }
  return {}
}

/** 제어 중임을 알리는 빨간 표시. X11에는 아직 없다(DEC-216) */
export function osIndicator(platform: NodeJS.Platform, warn: (message: string) => void): ControlIndicator | undefined {
  if (platform === 'win32') return new WindowIndicator((window) => Indicator.start({ window }), warn)
  if (platform === 'darwin') return new WindowIndicator((window) => MacIndicator.start(window), warn)
  return undefined
}
