import { fileURLToPath } from 'node:url'
import { IndicatorProcess, startHelper } from './indicator.ts'

export const OSASCRIPT = '/usr/bin/osascript'
export const SCRIPT = fileURLToPath(new URL('./macos-indicator.js', import.meta.url))

/** 제어 중임을 알리는 빨간 테두리와 마우스를 따라다니는 빨간 화살표. 바꾼 것이 없어 되돌릴 것도 없다 */
export class MacIndicator extends IndicatorProcess {
  /** 표시하지 못하면 undefined */
  static async start(window: string, options: { hidden?: boolean } = {}): Promise<MacIndicator | undefined> {
    const args = ['-l', 'JavaScript', SCRIPT, ...(options.hidden ? ['hidden'] : [])]
    const indicator = new MacIndicator(startHelper(OSASCRIPT, args))
    // 첫 창 번호를 받아 테두리를 그려 본 뒤에 준비됐다고 답한다
    indicator.follow(window)
    if (await indicator.ready()) return indicator
    await indicator.stop()
    return undefined
  }
}
