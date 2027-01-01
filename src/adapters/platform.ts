import type { ControlIndicator } from '../core/ports.ts'
import type { DriverOptions } from './drivers/agent-desktop.ts'
import { WindowIndicator } from './indicator.ts'
import { MacIndicator } from './macos/indicator.ts'
import { pointerMac, releaseMouse } from './macos/input.ts'
import { coveredMac } from './macos/windows.ts'
import { Indicator } from './windows/indicator.ts'
import { windowsSession } from './windows/session.ts'
import { pidAtX11, pidsOfClass, pointerX11, releaseMouseX11 } from './x11/client.ts'
import { X11Indicator } from './x11/indicator.ts'
import { loginLock } from './x11/session.ts'

/** 드라이버에 없어 OS별로 채우는 기능. Windows의 버튼 떼기는 시험 뒤 추가한다(DEC-209) */
export function osExtras(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Pick<DriverOptions, 'releaseMouse' | 'pidsOfClass' | 'screenLock' | 'covered' | 'pointer' | 'pidAt'> {
  if (platform === 'darwin') return { releaseMouse, covered: coveredMac, pointer: pointerMac }
  if (platform === 'linux') {
    return {
      releaseMouse: (deadlineMs) => releaseMouseX11(env, deadlineMs),
      pidsOfClass: (wmClass, deadlineMs) => pidsOfClass(env, wmClass, deadlineMs),
      pointer: (deadlineMs) => pointerX11(env, deadlineMs),
      pidAt: (at, deadlineMs) => pidAtX11(env, at, deadlineMs),
      screenLock: loginLock(env),
    }
  }
  if (platform === 'win32') {
    const { lock, pointer } = windowsSession(env)
    return { screenLock: lock, pointer }
  }
  return {}
}

/** 제어 중임을 알리는 빨간 표시(DEC-216) */
export function osIndicator(
  platform: NodeJS.Platform,
  warn: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): ControlIndicator | undefined {
  if (platform === 'win32') return new WindowIndicator((window) => Indicator.start({ window }), warn)
  if (platform === 'darwin') return new WindowIndicator((window) => MacIndicator.start(window), warn)
  if (platform === 'linux') return new WindowIndicator((window) => X11Indicator.start(env, window), warn)
  return undefined
}
